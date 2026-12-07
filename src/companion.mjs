// Local companion for Stremio: observes the user's selected external subtitle,
// measures its timing offset locally, and applies extraSubtitlesDelay in the player.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { connectStremio } from './cdp-client.mjs';
import { installBridge } from './player-bridge.mjs';
import {
  resolveMediaReference,
  resolvePythonExecutable,
  toSrt,
  measure,
} from './sync-core.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SETTINGS_FILE = path.join(ROOT, 'companion.json');
const userSettings = fs.existsSync(SETTINGS_FILE)
  ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8').replace(/^\uFEFF/, ''))
  : {};

const config = {
  port: 11452,
  lockPort: 11454,
  stremio: '',
  ffmpegDir: '',
  python: '',
  languages: [],
  maxOffsetSeconds: 120,
  sampleDurationSeconds: 600,
  preferEmbeddedSubsForLocalFiles: false,
  minZScore: 4.2,
  minPeakRatio: 1.55,
  minScore: 400,
  minSpeechSeconds: 10,
  wallBudgetSeconds: 22,
  stallTimeoutSeconds: 3.5,
  speechCacheMaxEntries: 25,
  ...userSettings,
};

const pythonBin = resolvePythonExecutable(ROOT, config.python);
const DATA_DIR = process.env.SYNCSUBS_DATA_DIR || path.join(ROOT, 'data', 'auto');
const WORK_DIR = path.join(DATA_DIR, 'work');
const SPEECH_CACHE_DIR = path.join(DATA_DIR, 'speech');
const OFFSETS_FILE = path.join(DATA_DIR, 'offsets.json');
const STATUS_FILE = path.join(DATA_DIR, 'status.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

let offsetCache = {};
try {
  offsetCache = JSON.parse(fs.readFileSync(OFFSETS_FILE, 'utf8').replace(/^\uFEFF/, ''));
} catch {
  offsetCache = {};
}

function writeAtomicJson(filePath, data) {
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  fs.renameSync(tmpPath, filePath);
}

function writeStatus(state, extra = {}) {
  const payload = { state, ...extra, at: new Date().toISOString() };
  writeAtomicJson(STATUS_FILE, payload);
  console.log(JSON.stringify(payload));
}

function defaultStremioPath() {
  if (config.stremio) return config.stremio;
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(localAppData, 'Programs', 'Stremio', 'stremio-shell-ng.exe'),
    path.join(localAppData, 'Programs', 'LNV', 'Stremio-4', 'stremio.exe'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

// Launch Stremio with local loopback WebView2 debugging enabled when started with --launch.
// Executed before acquiring the single-instance lock so clicking the shortcut again still opens/focuses Stremio.
if (process.argv.includes('--launch')) {
  const appPath = defaultStremioPath();
  const debugArgs = `${process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS || ''} --remote-debugging-port=${config.port} --remote-debugging-address=127.0.0.1`.trim();
  try {
    const child = spawn(appPath, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env: {
        ...process.env,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: debugArgs,
      },
    });
    child.on('error', () => writeStatus('launch-failed'));
    child.unref();
  } catch {
    writeStatus('launch-failed');
  }
}

// Single-instance loopback lock.
const lockPort = Number(process.env.SYNCSUBS_LOCK_PORT || config.lockPort);
const lockServer = net.createServer((socket) => socket.destroy());
try {
  await new Promise((resolve, reject) => {
    lockServer.once('error', reject);
    lockServer.listen(lockPort, '127.0.0.1', resolve);
  });
} catch {
  process.exit(0);
}

let session = null;
let runningJob = null;
let lastKey = '';
let stopping = false;
let lastContactAt = Date.now();
let hasConnected = false;

const handleShutdown = () => {
  stopping = true;
  runningJob?.controller.abort();
};
process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);

async function showToast(client, text) {
  try {
    await client.evaluate(`window.__syncSubs?.toast(${JSON.stringify(text)})`);
  } catch {
    // Ignore toast failures if the page is navigating or closing.
  }
}

function formatOffsetSeconds(offsetMs) {
  const seconds = offsetMs / 1000;
  return `${seconds > 0 ? '+' : ''}${seconds.toFixed(2)} s`;
}

async function handleSubtitleSelection(client, expected, controller) {
  const { signal } = controller;
  await showToast(client, 'SyncSubs: analyzing subtitle timing…');
  writeStatus('analyzing', { lang: expected.track.lang || 'unknown' });

  const rawSubtitle = await client.evaluate(
    `window.__syncSubs.subtitle(${JSON.stringify(expected)})`,
  );
  const subtitleSrt = toSrt(rawSubtitle);
  const reference = resolveMediaReference(expected.videoUrl);

  if (!reference) {
    await showToast(client, 'SyncSubs: unsupported media source. Kept original subtitle timing.');
    writeStatus('unsupported-media');
    return;
  }

  const cacheKey = createHash('sha256')
    .update(JSON.stringify([reference.target, expected.audioStream, subtitleSrt]))
    .digest('hex');

  let result = offsetCache[cacheKey];
  if (
    !result?.ok ||
    typeof result.offsetMs !== 'number' ||
    Math.abs(result.offsetMs) >= config.maxOffsetSeconds * 1000 - 100
  ) {
    result = null;
  }

  if (!result) {
    const retryDelaysMs = [10000, 12000, 15000, 18000, 20000];
    let currentMaxDuration = config.sampleDurationSeconds;

    for (let attempt = 0; attempt <= retryDelaysMs.length && !signal.aborted; attempt++) {
      result = await measure({
        reference,
        text: subtitleSrt,
        audioStream: expected.audioStream,
        python: pythonBin,
        ffmpegDir: config.ffmpegDir,
        workRoot: WORK_DIR,
        speechCacheDir: SPEECH_CACHE_DIR,
        speechCacheMaxEntries: config.speechCacheMaxEntries,
        maxDurationSeconds: currentMaxDuration,
        maxOffsetSeconds: config.maxOffsetSeconds,
        preferEmbeddedSubs: config.preferEmbeddedSubsForLocalFiles,
        minZScore: config.minZScore,
        minPeakRatio: config.minPeakRatio,
        minScore: config.minScore,
        minSpeechSeconds: config.minSpeechSeconds,
        wallBudgetSeconds: config.wallBudgetSeconds,
        stallTimeoutSeconds: config.stallTimeoutSeconds,
        signal,
      });

      if (result.ok || signal.aborted) break;

      const analyzedSeconds = Number(result.refDurationSeconds) || 0;
      const hasFullSpan = !result.partial && analyzedSeconds >= 360;

      // Permanent / decisive failures: stop immediately instead of making the user wait.
      const alwaysFatal = new Set([
        'aligner-unavailable',
        'empty-subtitle-speech',
        'fps-drift-mismatch',
      ]);
      if (
        alwaysFatal.has(result.reason) ||
        (hasFullSpan && (result.reason === 'low-confidence' || result.reason === 'offset-out-of-range'))
      ) {
        break;
      }

      // If we reached the end of our window without stalling and still had too little dialogue
      // (e.g. a very long silent opening), expand the window on the next try.
      if (!result.partial && currentMaxDuration > 0 && analyzedSeconds >= currentMaxDuration * 0.9) {
        currentMaxDuration = Math.min(currentMaxDuration * 2, 1200);
      }

      if (attempt < retryDelaysMs.length) {
        const progressLabel =
          analyzedSeconds >= 10
            ? `SyncSubs: waiting for more audio (${Math.round(analyzedSeconds)}s buffered)…`
            : 'SyncSubs: waiting for more audio to measure timing accurately…';
        writeStatus('buffering', {
          attempt: attempt + 1,
          reason: result.reason,
          refDurationSeconds: result.refDurationSeconds,
          speechSeconds: result.speechSeconds,
          partial: result.partial,
        });
        await showToast(client, progressLabel);
        await sleep(retryDelaysMs[attempt], null, { signal });
      }
    }

    if (signal.aborted) return;

    if (!result?.ok) {
      writeStatus('not-confident', {
        reason: result?.reason,
        score: result?.score,
        zScore: result?.zScore,
        peakRatio: result?.peakRatio,
        refDurationSeconds: result?.refDurationSeconds,
        speechSeconds: result?.speechSeconds,
        partial: result?.partial,
        fpsDrift: result?.fpsDrift,
        detectedScale: result?.detectedScale,
        detail: result?.detail,
      });

      if (result?.reason === 'aligner-unavailable') {
        await showToast(client, 'SyncSubs: Python/ffsubsync aligner not found. Run scripts/setup.ps1.');
      } else if (result?.reason === 'fps-drift-mismatch') {
        await showToast(
          client,
          'SyncSubs: subtitle framerate differs from the video. Kept original timing — try another subtitle.',
        );
      } else if (result?.reason === 'offset-out-of-range') {
        await showToast(
          client,
          `SyncSubs: subtitle offset exceeds ±${config.maxOffsetSeconds}s. Kept original timing.`,
        );
      } else {
        await showToast(
          client,
          'SyncSubs: could not find a confident match. Kept original timing — try another subtitle.',
        );
      }
      return;
    }

    offsetCache[cacheKey] = {
      ...result,
      at: new Date().toISOString(),
    };
    writeAtomicJson(OFFSETS_FILE, offsetCache);
  }

  if (signal.aborted) return;

  const applied = await client.evaluate(
    `window.__syncSubs.apply(${JSON.stringify(expected)}, ${result.offsetMs})`,
  );

  if (applied?.applied) {
    writeStatus('applied', {
      offsetMs: applied.delayMs,
      score: result.score,
      zScore: result.zScore,
      peakRatio: result.peakRatio,
      refDurationSeconds: result.refDurationSeconds,
      method: result.method,
      fpsDrift: Boolean(result.fpsDrift),
      detectedScale: result.detectedScale ?? 1,
    });

    const formatted = formatOffsetSeconds(result.offsetMs);
    if (result.fpsDrift) {
      await showToast(
        client,
        `SyncSubs: synced (${formatted}), but FPS drift detected — try another subtitle if it drifts`,
      );
    } else {
      await showToast(client, `SyncSubs: subtitle synced (${formatted}) ✓`);
    }
  } else {
    writeStatus('not-applied', { reason: applied?.reason });
    await showToast(client, 'SyncSubs: selection or manual delay changed; kept your adjustment.');
  }
}

const bridgeOptions = {
  languages: config.languages,
  maxOffsetMs: config.maxOffsetSeconds * 1000,
};

writeStatus('starting');

while (!stopping) {
  try {
    if (!session?.open) {
      session?.close();
      session = await connectStremio(config.port);
      lastKey = '';
      hasConnected = true;
      writeStatus('waiting-for-subtitle');
    }

    await session.evaluate(
      `(${installBridge.toString()})(${JSON.stringify(bridgeOptions)})`,
    );
    lastContactAt = Date.now();

    const current = await session.evaluate('window.__syncSubs.get()');
    const key = current?.key || '';

    if (key !== lastKey) {
      lastKey = key;
      runningJob?.controller.abort();

      if (current) {
        const activeClient = session;
        const job = { controller: new AbortController() };
        runningJob = job;

        handleSubtitleSelection(activeClient, current, job.controller)
          .catch(async (error) => {
            if (!job.controller.signal.aborted) {
              const reason = /subtitle-format/.test(error.message)
                ? 'subtitle-format-unsupported'
                : 'processing-failed';
              writeStatus('error', { reason });
              await showToast(
                activeClient,
                'SyncSubs: could not process this subtitle. Kept original timing.',
              );
            }
          })
          .finally(() => {
            if (runningJob === job) {
              runningJob = null;
            }
          });
      }
    }
  } catch {
    session?.close();
    session = null;
    runningJob?.controller.abort();
    lastKey = '';

    const disconnectGraceMs = hasConnected ? 12000 : 20000;
    if (Date.now() - lastContactAt > disconnectGraceMs) {
      writeStatus(hasConnected ? 'stremio-closed' : 'restart-stremio-from-shortcut');
      if (!hasConnected && process.argv.includes('--launch') && process.platform === 'win32') {
        spawn('wscript.exe', [path.join(ROOT, 'scripts', 'already-running.vbs')], {
          windowsHide: true,
          stdio: 'ignore',
        }).unref();
      }
      break;
    }
  }

  await sleep(750);
}

runningJob?.controller.abort();
session?.close();
lockServer.close();
