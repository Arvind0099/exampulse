// Fetches one source with a per-source deadline, one retry for transient failures,
// conditional request headers, and a response size cap.

export const USER_AGENT = 'ExamNewsWorker/0.2 (+exam notice aggregator)';
export const MAX_BYTES = 3 * 1024 * 1024;

const DEFAULT_ACCEPT = {
  html: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
  rss: 'application/rss+xml,application/atom+xml;q=0.9,application/xml;q=0.9,text/xml;q=0.9,*/*;q=0.5',
  json: 'application/json;q=1,*/*;q=0.5',
};

const clock = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What a stored ETag/Last-Modified was obtained for. Validators are only sent while this is
// unchanged, so a 304 never re-serves items fetched from another URL, built by an older adapter
// (SourceDef.version) or labelled with older source metadata.
export function validatorKey(source) {
  return JSON.stringify([
    source.url, source.name, source.category, source.type, source.officialSite ?? null, source.maxItems ?? null,
    String(source.version ?? ''),
  ]);
}

async function cancelBody(response) {
  try { await response.body?.cancel(); } catch { /* body already consumed or closed */ }
}

// Returns null when the body exceeds maxBytes.
async function readTextCapped(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    return text.length > maxBytes ? null : text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Result: {kind: 'ok'|'not_modified'|'error', body?, finalUrl, httpStatus, etag, lastModified, error, attempts}
 * The deadline starts when this is called, so callers should call it only once a connection slot is free.
 */
export async function fetchSource(source, {
  previousState = null,
  fetchImpl,
  timeoutMs = 8000,
  retries = 1,
  retryDelayMs = 300,
  maxBytes = MAX_BYTES,
  sleep = defaultSleep,
} = {}) {
  const headers = {
    'user-agent': USER_AGENT,
    accept: source.accept || DEFAULT_ACCEPT[source.format] || '*/*',
  };
  if (previousState && previousState.validatorKey === validatorKey(source)) {
    if (previousState.etag) headers['if-none-match'] = previousState.etag;
    if (previousState.lastModified) headers['if-modified-since'] = previousState.lastModified;
  }
  const conditional = Boolean(headers['if-none-match'] || headers['if-modified-since']);
  const deadline = clock() + timeoutMs;

  const attempt = async () => {
    const controller = new AbortController();
    let timedOut = false;
    let httpStatus = null;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(1, deadline - clock()));
    try {
      const response = await fetchImpl(source.url, { method: 'GET', headers, signal: controller.signal, redirect: 'follow' });
      httpStatus = response.status;
      const meta = {
        finalUrl: response.url || source.url,
        httpStatus,
        etag: response.headers.get('etag'),
        lastModified: response.headers.get('last-modified'),
      };
      if (response.status === 304) {
        await cancelBody(response);
        return conditional
          ? { kind: 'not_modified', ...meta, error: null }
          : { kind: 'error', ...meta, error: 'http_304', retryable: false };
      }
      if (!response.ok) {
        await cancelBody(response);
        return { kind: 'error', ...meta, error: `http_${response.status}`, retryable: response.status >= 500 || response.status === 429 };
      }
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await cancelBody(response);
        return { kind: 'error', ...meta, error: 'too_large', retryable: false };
      }
      const body = await readTextCapped(response, maxBytes);
      if (body === null) return { kind: 'error', ...meta, error: 'too_large', retryable: false };
      return { kind: 'ok', ...meta, body, error: null };
    } catch {
      return {
        kind: 'error', finalUrl: source.url, httpStatus, etag: null, lastModified: null,
        error: timedOut ? 'timeout' : 'network', retryable: !timedOut,
      };
    } finally {
      clearTimeout(timer);
    }
  };

  let result;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    result = await attempt();
    if (result.kind !== 'error' || !result.retryable || attempts > retries) break;
    if (deadline - clock() < retryDelayMs + 50) break;
    await sleep(retryDelayMs);
  }
  const { retryable, ...rest } = result;
  return { ...rest, attempts };
}
