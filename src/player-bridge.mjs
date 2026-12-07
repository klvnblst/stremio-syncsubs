// Injected at runtime into the user's Stremio WebView via CDP.
// No Stremio installation files are modified.
// Must remain self-contained so its source can be serialized and evaluated in the page.

export function installBridge(initialOptions = {}) {
  const BRIDGE_VERSION = 4;

  function normalizeConfig(opts) {
    const languages = Array.isArray(opts?.languages)
      ? opts.languages.map((lang) => String(lang).trim().toLowerCase().replace(/_/g, '-')).filter(Boolean)
      : [];
    const maxOffsetMs =
      Number.isFinite(opts?.maxOffsetMs) && opts.maxOffsetMs > 0
        ? Math.round(opts.maxOffsetMs)
        : 120000;
    return { languages, maxOffsetMs };
  }

  if (window.__syncSubs?.version === BRIDGE_VERSION) {
    window.__syncSubs.configure(initialOptions);
    return true;
  }

  let config = normalizeConfig(initialOptions);
  const records = [];
  const seenVideos = new WeakSet();
  let revision = 0;
  let lastDiscoveryAt = 0;
  let lastHref = '';

  const OBSERVED_PROPS = [
    'stream',
    'loaded',
    'extraSubtitlesTracks',
    'selectedExtraSubtitlesTrackId',
    'extraSubtitlesDelay',
    'selectedAudioTrackId',
    'audioTracks',
  ];

  function matchesLanguage(trackLang) {
    if (!config.languages.length) {
      return true;
    }
    const normalized = String(trackLang || '')
      .trim()
      .toLowerCase()
      .replace(/_/g, '-');
    if (!normalized) {
      return false;
    }
    return config.languages.some(
      (allowed) => normalized === allowed || normalized.startsWith(`${allowed}-`),
    );
  }

  function audioStream(state) {
    const tracks = state.audioTracks || [];
    if (!tracks.length) {
      return null;
    }
    const index = tracks.findIndex((track) => track.id === state.selectedAudioTrackId);
    return index < 0 ? null : `a:${index}`;
  }

  function identity(state) {
    const track = (state.extraSubtitlesTracks || []).find(
      (item) => item.id === state.selectedExtraSubtitlesTrackId,
    );
    return JSON.stringify([
      state.stream?.url,
      track?.id,
      track?.url,
      state.selectedAudioTrackId,
      audioStream(state),
    ]);
  }

  function discover() {
    lastDiscoveryAt = Date.now();
    const seenFibers = new Set();

    for (const element of document.querySelectorAll('*')) {
      const fiberKey = Object.keys(element).find((key) => key.startsWith('__reactFiber$'));
      if (!fiberKey) continue;

      for (let fiber = element[fiberKey]; fiber && !seenFibers.has(fiber); fiber = fiber.return) {
        seenFibers.add(fiber);
        for (let hook = fiber.memoizedState; hook; hook = hook.next) {
          const video = hook.memoizedState?.current;
          if (
            !video ||
            typeof video.dispatch !== 'function' ||
            typeof video.on !== 'function' ||
            typeof video.destroy !== 'function' ||
            seenVideos.has(video)
          ) {
            continue;
          }

          seenVideos.add(video);
          const record = { video, state: {}, token: ++revision };
          records.push(record);

          const onPropChange = (name, value) => {
            const beforeIdentity = identity(record.state);
            const previousDelay = record.state.extraSubtitlesDelay;
            record.state[name] = value;

            if (
              beforeIdentity !== identity(record.state) ||
              (name === 'extraSubtitlesDelay' && previousDelay !== value)
            ) {
              record.token = ++revision;
            }
          };

          video.on('propValue', onPropChange);
          video.on('propChanged', onPropChange);
          for (const propName of OBSERVED_PROPS) {
            try {
              video.dispatch({ type: 'observeProp', propName });
            } catch {
              // Some player backends may not expose every prop immediately.
            }
          }
        }
      }
    }
  }

  function findLoadedRecord() {
    for (let i = records.length - 1; i >= 0; i--) {
      const rec = records[i];
      if (rec.state.stream?.url && rec.state.loaded) {
        return rec;
      }
    }
    return null;
  }

  function active() {
    const currentHref = typeof location !== 'undefined' ? String(location.href || '') : '';
    const hrefChanged = currentHref !== lastHref;
    let record = findLoadedRecord();
    const now = Date.now();
    if (
      hrefChanged ||
      (!record && now - lastDiscoveryAt >= 1000) ||
      (record && now - lastDiscoveryAt >= 3000)
    ) {
      lastHref = currentHref;
      discover();
      record = findLoadedRecord();
    }
    return record;
  }

  function get() {
    const record = active();
    if (!record) return null;

    const state = record.state;
    const track = (state.extraSubtitlesTracks || []).find(
      (item) => item.id === state.selectedExtraSubtitlesTrackId,
    );
    if (!track || !matchesLanguage(track.lang)) {
      return null;
    }

    const audio = audioStream(state);
    if (audio === null) {
      return null;
    }

    return {
      key: identity(state),
      token: record.token,
      videoUrl: state.stream.url,
      track: {
        id: track.id,
        lang: track.lang || '',
        url: track.url,
        fallbackUrl: track.fallbackUrl,
      },
      audioStream: audio,
      delayMs: Number(state.extraSubtitlesDelay) || 0,
    };
  }

  function apply(expected, offsetMs) {
    const current = get();
    if (
      !current ||
      current.key !== expected.key ||
      current.token !== expected.token ||
      current.audioStream !== expected.audioStream ||
      current.delayMs !== expected.delayMs
    ) {
      return { applied: false, reason: 'selection-or-manual-delay-changed' };
    }

    if (!Number.isFinite(offsetMs) || Math.abs(offsetMs) > config.maxOffsetMs) {
      return { applied: false, reason: 'invalid-offset' };
    }

    const rounded = Math.round(offsetMs);
    active().video.dispatch({
      type: 'setProp',
      propName: 'extraSubtitlesDelay',
      propValue: rounded,
    });

    const after = get();
    return {
      applied: after?.delayMs === rounded,
      delayMs: after?.delayMs,
    };
  }

  async function subtitle(expected) {
    const current = get();
    if (!current || current.key !== expected.key || current.token !== expected.token) {
      throw new Error('selection-changed');
    }

    const record = active();
    const track = (record.state.extraSubtitlesTracks || []).find(
      (item) => item.id === current.track.id,
    );
    if (!track) {
      throw new Error('selection-changed');
    }

    let text;
    if (typeof track.content === 'string') {
      text = track.content;
    } else {
      const urls = [track.url, track.fallbackUrl].filter(Boolean);
      let lastError = 'subtitle-download-failed';
      for (const candidateUrl of urls) {
        try {
          const response = await fetch(candidateUrl, { signal: AbortSignal.timeout(20000) });
          if (response.ok) {
            text = await response.text();
            break;
          }
          lastError = `subtitle-download-failed:${response.status}`;
        } catch {
          lastError = 'subtitle-download-failed';
        }
      }
      if (typeof text !== 'string') {
        throw new Error(lastError);
      }
    }

    if (text.length > 2000000) {
      throw new Error('subtitle-too-large');
    }
    if (get()?.key !== expected.key) {
      throw new Error('selection-changed');
    }
    return text;
  }

  function toast(text) {
    let el = document.getElementById('syncsubs-status');
    if (!el) {
      el = document.createElement('div');
      el.id = 'syncsubs-status';
      el.style.cssText = [
        'position:fixed',
        'right:22px',
        'top:22px',
        'z-index:2147483646',
        'max-width:420px',
        'padding:12px 16px',
        'border-radius:10px',
        'background:rgba(17,24,39,.94)',
        'color:#e4fff5',
        'font:14px/1.5 system-ui,-apple-system,sans-serif',
        'pointer-events:none',
        'border:1px solid #4ac69b',
        'box-shadow:0 4px 24px #0006',
      ].join(';');
      document.body.append(el);
    }
    el.textContent = text;
    el.hidden = false;
    clearTimeout(window.__syncSubsToast);
    window.__syncSubsToast = setTimeout(() => {
      el.hidden = true;
    }, 8500);
  }

  function configure(nextOptions) {
    config = normalizeConfig(nextOptions);
    return config;
  }

  window.__syncSubs = {
    version: BRIDGE_VERSION,
    configure,
    discover,
    get,
    apply,
    subtitle,
    toast,
  };
  return true;
}
