import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { installBridge } from '../src/player-bridge.mjs';

function createMockPlayer(bridgeOptions = {}, initialTrack = { id: 'en', lang: 'eng', url: 'http://127.0.0.1/sub.vtt' }) {
  const events = new EventEmitter();
  const state = {
    loaded: true,
    stream: { url: 'http://127.0.0.1:8080/video/sample.mp4' },
    extraSubtitlesTracks: [initialTrack],
    selectedExtraSubtitlesTrackId: initialTrack.id,
    selectedAudioTrackId: 'EMBEDDED_1',
    audioTracks: [{ id: 'EMBEDDED_1' }],
    extraSubtitlesDelay: 0,
  };

  const video = {
    on: events.on.bind(events),
    destroy() {},
    dispatch(action) {
      if (action.type === 'observeProp') {
        events.emit('propValue', action.propName, state[action.propName]);
      }
      if (action.type === 'setProp') {
        state[action.propName] = action.propValue;
        events.emit('propChanged', action.propName, action.propValue);
      }
    },
  };

  const element = {
    __reactFiber$test: {
      memoizedState: { memoizedState: { current: video }, next: null },
      return: null,
    },
  };

  let queryCount = 0;
  const ctx = vm.createContext({
    document: {
      querySelectorAll: () => {
        queryCount++;
        return [element];
      },
    },
    console,
  });
  ctx.window = ctx;

  vm.runInContext(`(${installBridge.toString()})(${JSON.stringify(bridgeOptions)})`, ctx);
  return {
    bridge: ctx.__syncSubs,
    video,
    state,
    getQueryCount: () => queryCount,
  };
}

test('accepts any external subtitle language by default and applies delay cleanly', () => {
  const { bridge, state } = createMockPlayer();
  const snapshot = bridge.get();
  assert.equal(snapshot.track.id, 'en');
  assert.equal(snapshot.track.lang, 'eng');
  assert.equal(snapshot.audioStream, 'a:0');

  const applied = bridge.apply(snapshot, -24310);
  assert.equal(applied.applied, true);
  assert.equal(applied.delayMs, -24310);
  assert.equal(state.extraSubtitlesDelay, -24310);
});

test('respects configured language filter when provided', () => {
  const { bridge } = createMockPlayer(
    { languages: ['pt', 'por', 'pob'] },
    { id: 'en', lang: 'eng', url: 'http://127.0.0.1/en.vtt' },
  );
  assert.equal(bridge.get(), null);

  bridge.configure({ languages: ['eng', 'pt'] });
  assert.equal(bridge.get()?.track.id, 'en');

  const ptPlayer = createMockPlayer(
    { languages: ['pt'] },
    { id: 'br', lang: 'pt_BR', url: 'http://127.0.0.1/br.vtt' },
  );
  assert.equal(ptPlayer.bridge.get()?.track.id, 'br');
});

test('avoids repeated full-DOM scans while a loaded player instance is active', () => {
  const { bridge, getQueryCount } = createMockPlayer();
  assert.ok(bridge.get());
  assert.equal(getQueryCount(), 1);

  for (let i = 0; i < 10; i++) {
    assert.ok(bridge.get());
  }
  assert.equal(getQueryCount(), 1, 'should not re-scan the DOM once the active player is attached');
});

test('does not apply an old result after media or selected subtitle changes', () => {
  const { bridge, video, state } = createMockPlayer();
  const before = bridge.get();
  video.dispatch({
    type: 'setProp',
    propName: 'stream',
    propValue: { url: 'http://127.0.0.1:8080/video/next-episode.mp4' },
  });

  assert.equal(bridge.apply(before, -12000).applied, false);
  assert.equal(state.extraSubtitlesDelay, 0);
});

test('never overwrites a manual +/- adjustment made while analysis was running', () => {
  const { bridge, video, state } = createMockPlayer();
  const before = bridge.get();
  video.dispatch({ type: 'setProp', propName: 'extraSubtitlesDelay', propValue: 1200 });

  assert.equal(bridge.apply(before, -24310).applied, false);
  assert.equal(state.extraSubtitlesDelay, 1200);
});

test('rejects in-flight analysis when audio stream mapping changes', () => {
  const { bridge, video, state } = createMockPlayer();
  const before = bridge.get();
  video.dispatch({
    type: 'setProp',
    propName: 'audioTracks',
    propValue: [{ id: 'EMBEDDED_2' }, { id: 'EMBEDDED_1' }],
  });

  assert.equal(bridge.apply(before, -10000).applied, false);
  assert.equal(state.extraSubtitlesDelay, 0);

  const updated = bridge.get();
  assert.equal(updated.audioStream, 'a:1');
  assert.equal(bridge.apply(updated, -10000).applied, true);
  assert.equal(state.extraSubtitlesDelay, -10000);
});

test('enforces configured maxOffsetMs boundary', () => {
  const { bridge, state } = createMockPlayer({ maxOffsetMs: 120000 });
  const before = bridge.get();

  assert.equal(bridge.apply(before, 125000).applied, false);
  assert.equal(state.extraSubtitlesDelay, 0);

  assert.equal(bridge.apply(before, 95000).applied, true);
  assert.equal(state.extraSubtitlesDelay, 95000);
});

test('re-discovers a newly mounted player instance when the route changes', () => {
  const makeVideo = (url, trackId) => {
    const events = new EventEmitter();
    const state = {
      loaded: true,
      stream: { url },
      extraSubtitlesTracks: [{ id: trackId, lang: 'en', url: `http://127.0.0.1/${trackId}.vtt` }],
      selectedExtraSubtitlesTrackId: trackId,
      selectedAudioTrackId: 'A1',
      audioTracks: [{ id: 'A1' }],
      extraSubtitlesDelay: 0,
    };
    const video = {
      on: events.on.bind(events),
      destroy() {},
      dispatch(action) {
        if (action.type === 'observeProp') {
          events.emit('propValue', action.propName, state[action.propName]);
        }
        if (action.type === 'setProp') {
          state[action.propName] = action.propValue;
          events.emit('propChanged', action.propName, action.propValue);
        }
      },
    };
    return {
      __reactFiber$test: {
        memoizedState: { memoizedState: { current: video }, next: null },
        return: null,
      },
    };
  };

  let elements = [makeVideo('http://127.0.0.1:8080/video/first.mp4', 'sub-1')];
  const loc = { href: 'https://web.stremio.com/#/player/first' };
  const ctx = vm.createContext({
    document: { querySelectorAll: () => elements },
    location: loc,
    console,
  });
  ctx.window = ctx;
  vm.runInContext(`(${installBridge.toString()})()`, ctx);

  assert.equal(ctx.__syncSubs.get()?.track.id, 'sub-1');

  // Mount a new player for a second video without unsetting loaded on the first one.
  elements = [makeVideo('http://127.0.0.1:8080/video/second.mp4', 'sub-2')];
  loc.href = 'https://web.stremio.com/#/player/second';

  assert.equal(ctx.__syncSubs.get()?.track.id, 'sub-2');
});
