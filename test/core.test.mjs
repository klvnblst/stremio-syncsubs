import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  resolveMediaReference,
  parseAlignerOutput,
  pruneSpeechCache,
} from '../src/sync-core.mjs';

test('resolves HTTP(S) URLs, file:// URLs, and existing local files agnostically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syncsubs-media-'));
  const sampleFile = path.join(dir, 'sample.mkv');
  try {
    fs.writeFileSync(sampleFile, 'placeholder');

    assert.deepEqual(resolveMediaReference('http://127.0.0.1:11470/stream/video.mkv'), {
      target: 'http://127.0.0.1:11470/stream/video.mkv',
      isRemote: true,
    });
    assert.deepEqual(resolveMediaReference('https://media.example.org/public-domain.mp4'), {
      target: 'https://media.example.org/public-domain.mp4',
      isRemote: true,
    });
    assert.deepEqual(resolveMediaReference(pathToFileURL(sampleFile).href), {
      target: sampleFile,
      isRemote: false,
    });
    assert.deepEqual(resolveMediaReference(sampleFile), {
      target: sampleFile,
      isRemote: false,
    });

    assert.equal(resolveMediaReference(path.join(dir, 'missing.mkv')), null);
    assert.equal(resolveMediaReference('javascript:alert(1)'), null);
    assert.equal(resolveMediaReference(''), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parses structured aligner JSON output and rejects invalid or failed runs', () => {
  const okJson = JSON.stringify({
    ok: true,
    offsetMs: -3450,
    score: 18420,
    zScore: 14.2,
    method: 'audio-vad',
    fpsDrift: false,
    detectedScale: 1,
  });
  assert.deepEqual(parseAlignerOutput(okJson, 0), JSON.parse(okJson));

  assert.deepEqual(parseAlignerOutput('not json at all', 0), {
    ok: false,
    reason: 'aligner-failed',
  });
  assert.deepEqual(parseAlignerOutput(okJson, 1), {
    ok: false,
    reason: 'aligner-failed',
  });
});

test('prunes speech cache to keep only the most recent entries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syncsubs-cache-'));
  try {
    const names = ['a.npz', 'b.npz', 'c.npz', 'd.npz'];
    names.forEach((name, idx) => {
      const fullPath = path.join(dir, name);
      fs.writeFileSync(fullPath, String(idx));
      const ts = new Date(Date.now() - (names.length - idx) * 10000);
      fs.utimesSync(fullPath, ts, ts);
    });

    pruneSpeechCache(dir, 2);
    const remaining = fs.readdirSync(dir).sort();
    assert.deepEqual(remaining, ['c.npz', 'd.npz']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
