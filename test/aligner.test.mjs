import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { measure } from '../src/sync-core.mjs';

const pythonBin = process.env.SYNCSUBS_TEST_PYTHON || '';
const hasAlignerEnv = (() => {
  if (!pythonBin || !fs.existsSync(pythonBin)) return false;
  try {
    execFileSync(pythonBin, ['-c', 'import ffsubsync, numpy'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

function formatSrtTime(totalSeconds) {
  const ms = Math.max(0, Math.round(totalSeconds * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const rem = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rem).padStart(3, '0')}`;
}

function buildSrtFromIntervals(intervals, shiftSeconds = 0, scale = 1.0) {
  return intervals
    .map(([start, end], index) => {
      const a = start * scale + shiftSeconds;
      const b = end * scale + shiftSeconds;
      return `${index + 1}\n${formatSrtTime(a)} --> ${formatSrtTime(b)}\nDialogue line ${index + 1}\n`;
    })
    .join('\n');
}

// Deterministic pseudo-random speech timeline (310s total, ~115s of speech).
function buildSyntheticTimeline() {
  const intervals = [];
  let t = 4.0;
  let seed = 42;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  while (t < 305) {
    const dur = 1.2 + nextRand() * 2.6;
    intervals.push([t, t + dur]);
    t += dur + 1.0 + nextRand() * 4.5;
  }
  return intervals;
}

test(
  'aligner.py accurately recovers offset, reuses .npz cache, rejects unrelated subtitles, and flags FPS drift',
  { skip: !hasAlignerEnv, timeout: 60000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syncsubs-aligner-test-'));
    try {
      const intervals = buildSyntheticTimeline();
      const cacheDir = path.join(dir, 'speech-cache');
      fs.mkdirSync(cacheDir, { recursive: true });

      // Write a synthetic cached speech vector (.npz) matching the timeline at 100 Hz.
      // This tests the full Python aligner pipeline deterministically without external media.
      const fakeVideoPath = path.join(dir, 'synthetic.mkv');
      fs.writeFileSync(fakeVideoPath, 'stub');

      const { createHash } = await import('node:crypto');
      const cacheKey = createHash('sha256')
        .update(JSON.stringify([fakeVideoPath, 'a:0', false]))
        .digest('hex')
        .slice(0, 24);
      const npzPath = path.join(cacheDir, `${cacheKey}.npz`);

      const pyCreateNpz = `
import json, sys, numpy as np
intervals = json.loads(sys.argv[1])
arr = np.zeros(315 * 100, dtype=np.float32)
for a, b in intervals:
    arr[int(a * 100):int(b * 100)] = 1.0
np.savez_compressed(sys.argv[2], speech=arr, method=np.array('audio-vad'))
`;
      execFileSync(pythonBin, ['-c', pyCreateNpz, JSON.stringify(intervals), npzPath]);

      // 1. Subtitle shifted +4.25s late -> aligner must recommend -4250 ms.
      const lateSrt = buildSrtFromIntervals(intervals, 4.25, 1.0);
      const res1 = await measure({
        reference: { target: fakeVideoPath, isRemote: false },
        text: lateSrt,
        audioStream: 'a:0',
        python: pythonBin,
        workRoot: path.join(dir, 'work'),
        speechCacheDir: cacheDir,
      });

      assert.equal(res1.ok, true, JSON.stringify(res1));
      assert.ok(Math.abs(res1.offsetMs - -4250) <= 50, JSON.stringify(res1));
      assert.equal(res1.method, 'audio-vad:cached');
      assert.equal(res1.fpsDrift, false);
      assert.ok(res1.zScore > 8, JSON.stringify(res1));
      assert.ok(res1.peakRatio > 3, JSON.stringify(res1));

      // 2. Subtitle with 25/23.976 FPS drift (1.0427x) -> aligner must detect fpsDrift.
      const driftedSrt = buildSrtFromIntervals(intervals, 1.0, 23.976 / 25.0);
      const resDrift = await measure({
        reference: { target: fakeVideoPath, isRemote: false },
        text: driftedSrt,
        audioStream: 'a:0',
        python: pythonBin,
        workRoot: path.join(dir, 'work'),
        speechCacheDir: cacheDir,
      });

      assert.equal(resDrift.fpsDrift, true, JSON.stringify(resDrift));
      assert.ok(Math.abs(resDrift.detectedScale - 25.0 / 23.976) < 0.01, JSON.stringify(resDrift));

      // 3. Completely unrelated subtitle cadence -> must be rejected with low confidence.
      const unrelatedIntervals = [];
      for (let t = 2; t < 220; t += 7.3) {
        unrelatedIntervals.push([t, t + 1.5]);
      }
      const unrelatedSrt = buildSrtFromIntervals(unrelatedIntervals, 0, 1.0);
      const resBad = await measure({
        reference: { target: fakeVideoPath, isRemote: false },
        text: unrelatedSrt,
        audioStream: 'a:0',
        python: pythonBin,
        workRoot: path.join(dir, 'work'),
        speechCacheDir: cacheDir,
      });

      assert.equal(resBad.ok, false, JSON.stringify(resBad));
      assert.equal(resBad.reason, 'low-confidence');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
