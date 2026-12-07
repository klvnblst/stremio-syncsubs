import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toSrt, cleanSubtitleForAlignment } from '../src/sync-core.mjs';

test('converts WebVTT (with BOM and short timestamps) into SRT without changing timestamps', () => {
  const vtt =
    '\uFEFFWEBVTT\n\ncue-a\n00:05.200 --> 00:07.329 align:start\nHello there!\n\ncue-b\n00:01:10.100 --> 00:01:12.000\nAnother line.\n';

  assert.equal(
    toSrt(vtt),
    '1\n00:00:05,200 --> 00:00:07,329\nHello there!\n\n2\n00:01:10,100 --> 00:01:12,000\nAnother line.\n\n',
  );
  assert.throws(() => toSrt('<html>blocked</html>'), /subtitle-format-unsupported/);
});

test('strips obvious non-dialogue cues before alignment while keeping real dialogue', () => {
  const srt = [
    '1\n00:00:01,000 --> 00:00:03,000\nSynced and corrected by Example\n',
    '2\n00:00:05,000 --> 00:00:07,000\n[dramatic music]\n',
    '3\n00:00:09,000 --> 00:00:11,000\nGood morning.\n',
    '4\n00:00:12,000 --> 00:00:14,000\nHow are you doing today?\n',
    '5\n00:00:15,000 --> 00:00:17,000\nPretty good, thanks.\n',
    '6\n00:00:18,000 --> 00:00:20,000\nLet us get started.\n',
    '7\n00:00:21,000 --> 00:00:23,000\nSounds like a plan.\n',
  ].join('\n');

  const cleaned = cleanSubtitleForAlignment(srt);
  assert.doesNotMatch(cleaned, /Synced and corrected/i);
  assert.doesNotMatch(cleaned, /\[dramatic music\]/i);
  assert.match(cleaned, /Good morning\./);
  assert.match(cleaned, /Sounds like a plan\./);
});

test('falls back to original SRT if noise filtering would discard over half of cues', () => {
  const mostlyTags = [
    '1\n00:00:01,000 --> 00:00:02,000\n[sighs]\n',
    '2\n00:00:03,000 --> 00:00:04,000\n[music]\n',
    '3\n00:00:05,000 --> 00:00:06,000\n(applause)\n',
    '4\n00:00:07,000 --> 00:00:08,000\n[wind blowing]\n',
    '5\n00:00:09,000 --> 00:00:10,000\nHello.\n',
  ].join('\n');

  assert.equal(cleanSubtitleForAlignment(mostlyTags), mostlyTags);
});
