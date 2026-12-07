import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';

const ALIGNER_SCRIPT = path.join(import.meta.dirname, 'aligner.py');

// Patterns for non-dialogue cues (translator credits, SDH sound-only tags, music notes)
// stripped only from the temporary copy passed to the aligner.
const NOISE_ONLY_RE = new RegExp(
  [
    '^\\s*(?:\\[[^\\]]+\\]|\\([^)]+\\)|♪[^♪]*♪|♫[^♫]*♫)\\s*$',
    '(?:https?:\\/\\/|www\\.)\\S+',
    '\\b(?:opensubtitles|subscene|addic7ed|synced\\s+and\\s+corrected|sync\\s+by|legendas\\s+por|traduzido\\s+por)\\b',
  ].join('|'),
  'i',
);

/**
 * Convert WebVTT or SRT text into normalized SRT without altering cue timestamps.
 */
export function toSrt(text) {
  const cleaned = String(text).replace(/^\uFEFF/, '');
  const cueRe =
    /(?:^|\r?\n)((?:\d+:)?\d{2}:\d{2}[.,]\d{3})[ \t]+-->[ \t]+((?:\d+:)?\d{2}:\d{2}[.,]\d{3})[^\r\n]*\r?\n([\s\S]*?)(?=\r?\n[ \t]*\r?\n|$)/g;
  const formatTime = (timestamp) =>
    (timestamp.split(':').length === 2 ? '00:' : '') + timestamp.replace('.', ',');

  const cues = [...cleaned.matchAll(cueRe)];
  if (!cues.length) {
    throw new Error('subtitle-format-unsupported');
  }

  return cues
    .map((match, index) => `${index + 1}\n${formatTime(match[1])} --> ${formatTime(match[2])}\n${match[3].trim()}\n\n`)
    .join('');
}

/**
 * Strip obvious non-dialogue cues (e.g. SDH sound tags, credit lines) from a
 * normalized SRT string to improve speech-alignment accuracy. Falls back to the
 * original SRT if filtering would remove too many cues.
 */
export function cleanSubtitleForAlignment(srtText) {
  const blocks = String(srtText)
    .trim()
    .split(/\r?\n\r?\n+/);

  if (blocks.length < 5) {
    return srtText;
  }

  const kept = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    if (lines.length < 3) continue;
    const timingLine = lines[1];
    const body = lines.slice(2).join('\n').replace(/<[^>]+>/g, '').trim();
    if (!body || NOISE_ONLY_RE.test(body)) continue;
    kept.push({ timingLine, body });
  }

  // Safety guard: never discard more than half of the cues.
  if (kept.length < Math.max(5, Math.floor(blocks.length * 0.5))) {
    return srtText;
  }

  return kept
    .map((cue, index) => `${index + 1}\n${cue.timingLine}\n${cue.body}\n\n`)
    .join('');
}

/**
 * Resolve the media source reported by the Stremio player into a reference that
 * FFmpeg/ffsubsync can read directly. Works with any HTTP(S) media stream or
 * local file, with zero assumptions about the underlying media source.
 */
export function resolveMediaReference(videoUrl) {
  if (!videoUrl || typeof videoUrl !== 'string') {
    return null;
  }

  const trimmed = videoUrl.trim();
  if (!trimmed) {
    return null;
  }

  // Direct local path (e.g., C:\Videos\movie.mkv or /home/user/movie.mkv).
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const resolved = path.resolve(trimmed);
      if (fs.statSync(resolved).isFile()) {
        return { target: resolved, isRemote: false };
      }
    } catch {
      return null;
    }
    return null;
  }

  try {
    const url = new URL(trimmed);
    if (url.protocol === 'file:') {
      const localPath = fileURLToPath(url);
      return fs.statSync(localPath).isFile() ? { target: localPath, isRemote: false } : null;
    }
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return { target: url.href, isRemote: true };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve the Python executable used to run aligner.py.
 */
export function resolvePythonExecutable(rootDir, configuredPython = '') {
  const candidates = [
    configuredPython,
    path.join(rootDir, 'tools', 'venv', 'Scripts', 'python.exe'),
    path.join(rootDir, 'tools', 'venv', 'bin', 'python'),
    path.join(rootDir, '.venv', 'Scripts', 'python.exe'),
    path.join(rootDir, '.venv', 'bin', 'python'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return process.platform === 'win32' ? 'python' : 'python3';
}

/**
 * Keep the speech-vector cache directory bounded to maxEntries (LRU by mtime).
 */
export function pruneSpeechCache(cacheDir, maxEntries = 25) {
  if (!cacheDir || maxEntries <= 0 || !fs.existsSync(cacheDir)) {
    return;
  }
  try {
    const entries = fs
      .readdirSync(cacheDir)
      .filter((name) => name.endsWith('.npz'))
      .map((name) => {
        const fullPath = path.join(cacheDir, name);
        return { fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const stale of entries.slice(maxEntries)) {
      try {
        fs.rmSync(stale.fullPath, { force: true });
      } catch {
        // Ignore locked or already deleted cache files.
      }
    }
  } catch {
    // Non-fatal maintenance error.
  }
}

/**
 * Parse the JSON output returned by aligner.py.
 */
export function parseAlignerOutput(stdout, exitCode) {
  const lines = String(stdout || '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const lastLine = lines.at(-1);

  if (exitCode !== 0 || !lastLine) {
    return { ok: false, reason: 'aligner-failed' };
  }

  try {
    const parsed = JSON.parse(lastLine);
    if (typeof parsed !== 'object' || parsed === null || typeof parsed.ok !== 'boolean') {
      return { ok: false, reason: 'aligner-failed' };
    }
    return parsed;
  } catch {
    return { ok: false, reason: 'aligner-failed' };
  }
}

/**
 * Measure the subtitle offset against the given media reference.
 */
export async function measure({
  reference,
  text,
  audioStream = 'a:0',
  python,
  ffmpegDir = '',
  workRoot,
  speechCacheDir = '',
  speechCacheMaxEntries = 25,
  maxDurationSeconds = 600,
  maxOffsetSeconds = 120,
  preferEmbeddedSubs = false,
  minZScore = 4.2,
  minPeakRatio = 1.55,
  minScore = 400,
  minSpeechSeconds = 10,
  wallBudgetSeconds = 22,
  stallTimeoutSeconds = 3.5,
  signal,
  timeoutMs = 120000,
}) {
  fs.mkdirSync(workRoot, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(workRoot, 'align-'));

  try {
    const normalizedSrt = toSrt(text);
    const cleanedSrt = cleanSubtitleForAlignment(normalizedSrt);
    const subtitlePath = path.join(tempDir, 'selected.srt');
    fs.writeFileSync(subtitlePath, cleanedSrt, 'utf8');

    let speechCachePath = '';
    if (speechCacheDir) {
      fs.mkdirSync(speechCacheDir, { recursive: true });
      const cacheKey = createHash('sha256')
        .update(
          JSON.stringify([
            reference.target,
            audioStream,
            preferEmbeddedSubs && !reference.isRemote,
          ]),
        )
        .digest('hex')
        .slice(0, 24);
      speechCachePath = path.join(speechCacheDir, `${cacheKey}.npz`);
    }

    const args = [
      ALIGNER_SCRIPT,
      '--reference',
      reference.target,
      '--subtitle',
      subtitlePath,
      '--audio-stream',
      audioStream,
      '--max-duration',
      String(maxDurationSeconds),
      '--max-offset',
      String(maxOffsetSeconds),
      '--min-zscore',
      String(minZScore),
      '--min-peak-ratio',
      String(minPeakRatio),
      '--min-score',
      String(minScore),
      '--min-speech-seconds',
      String(minSpeechSeconds),
      '--wall-budget',
      String(wallBudgetSeconds),
      '--stall-timeout',
      String(stallTimeoutSeconds),
    ];

    if (ffmpegDir) {
      args.push('--ffmpeg-path', ffmpegDir);
    }
    if (speechCachePath) {
      args.push('--speech-cache', speechCachePath);
    }
    if (preferEmbeddedSubs && !reference.isRemote) {
      args.push('--prefer-embedded-subs');
    }

    const result = await new Promise((resolve) => {
      if (signal?.aborted) {
        return resolve({ ok: false, reason: 'cancelled' });
      }

      const child = spawn(python, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let settled = false;

      child.stdout.on('data', (chunk) => {
        stdout = (stdout + chunk.toString('utf8')).slice(-200000);
      });
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-200000);
      });

      const terminate = () => {
        if (child.pid && process.platform === 'win32') {
          execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
        } else {
          try {
            child.kill('SIGTERM');
          } catch {
            // Process may already have exited.
          }
        }
      };

      const timer = setTimeout(terminate, timeoutMs);
      signal?.addEventListener('abort', terminate, { once: true });

      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', terminate);
        resolve(value);
      };

      child.on('error', () => finish({ ok: false, reason: 'aligner-unavailable' }));
      child.on('close', (code) => {
        if (signal?.aborted) {
          return finish({ ok: false, reason: 'cancelled' });
        }
        const parsed = parseAlignerOutput(stdout, code);
        if (!parsed.ok && !parsed.detail && stderr.trim()) {
          parsed.detail = stderr.trim().split(/\r?\n/).slice(-3).join(' | ');
        }
        finish(parsed);
      });
    });

    if (speechCacheDir) {
      pruneSpeechCache(speechCacheDir, speechCacheMaxEntries);
    }

    return result;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
