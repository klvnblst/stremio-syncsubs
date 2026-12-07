// Chrome DevTools Protocol (CDP) client restricted strictly to a local Stremio page.

const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const STREMIO_PAGE_RE = /^https:\/\/(web|app)\.stremio\.com\//;

export async function connectStremio(port = 11452) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) {
    throw new Error(`cdp-list-failed:${response.status}`);
  }

  const tabs = await response.json();
  const tab = tabs.find((entry) => entry.type === 'page' && STREMIO_PAGE_RE.test(entry.url || ''));
  if (!tab?.webSocketDebuggerUrl) {
    throw new Error('stremio-page-not-found');
  }

  const endpoint = new URL(tab.webSocketDebuggerUrl);
  if (!ALLOWED_LOCAL_HOSTS.has(endpoint.hostname)) {
    throw new Error('nonlocal-debugger-refused');
  }

  const ws = new WebSocket(endpoint);
  let requestId = 0;
  const pending = new Map();

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('cdp-open-timeout'));
    }, 5000);

    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('cdp-connect-failed'));
    };
  });

  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const entry = pending.get(message.id);
    if (!entry) return;

    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(new Error(message.error.message));
    } else {
      entry.resolve(message.result);
    }
  };

  ws.onclose = () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('cdp-closed'));
    }
    pending.clear();
  };

  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) {
        return reject(new Error('cdp-closed'));
      }
      const id = ++requestId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('cdp-request-timeout'));
      }, 30000);

      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  return {
    async evaluate(expression) {
      const result = await call('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) {
        throw new Error(
          result.exceptionDetails.exception?.description || result.exceptionDetails.text,
        );
      }
      return result.result?.value;
    },
    close: () => ws.close(),
    get open() {
      return ws.readyState === WebSocket.OPEN;
    },
  };
}
