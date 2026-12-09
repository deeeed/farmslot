// Transient HTTP 429 concurrency/rate-limit backoff wrapper for Pi model inference requests.
// Vision-capable endpoints can return HTTP 429 when concurrent requests saturate in-flight
// image-token budgets; Pi's built-in auto-retry exhausts 3 quick retries within ~14 seconds.
// Backing off gracefully here (bounded by one shared cumulative budget per turn) lets in-flight
// work clear without multiplying Pi's outer retry loop or replaying non-model HTTP requests.

/** Default initial backoff delay for transient HTTP 429 responses (5 seconds). */
export const DEFAULT_429_BASE_DELAY_MS = 5_000;

/** Default per-retry delay ceiling for transient HTTP 429 responses (30 seconds). */
export const DEFAULT_429_MAX_DELAY_MS = 30_000;

/** Default cumulative backoff wait budget per turn for transient HTTP 429 responses (60 seconds). */
export const DEFAULT_429_MAX_WAIT_MS = 60_000;

/** Hard ceiling on fetch-level 429 retries per call (guards against `Retry-After: 0` loops). */
export const DEFAULT_429_MAX_RETRIES = 12;

/** Marker preventing nested wrapping of the same fetch function. */
export const RATE_LIMIT_FETCH_MARKER = Symbol.for('farmslot.pi.rateLimitFetch');

// Mirrors Pi's terminal provider-limit classifications plus billing/account exhaustion errors so
// permanent 429s fail fast without delaying Pi's own terminal handling.
const PERMANENT_429_PATTERN = new RegExp(
  [
    'GoUsageLimitError',
    'FreeUsageLimitError',
    'Monthly usage limit reached',
    'available balance',
    'insufficient_quota',
    'out of budget',
    'quota[_\\s-]*exceeded',
    'billing',
    'credit[_\\s-]*balance',
    'spend[_\\s-]*limit',
    'budget[_\\s-]*exceeded',
    'account[_\\s-]*(?:suspended|disabled|deactivated)',
    'payment[_\\s-]*required',
    'subscription_sharing_usage_limit_exceeded',
    'subscription_sharing_workplace_individual_usage_limit_exceeded',
    '"code"\\s*:\\s*"?1308(?![0-9])',
  ].join('|'),
  'i',
);

// Only retry model inference POST endpoints (never MCP HTTP/JSON-RPC tool calls or catalog GETs).
const MODEL_INFERENCE_PATH_PATTERN =
  /(?:\/chat\/completions|\/codex\/responses|\/messages|\/v\d+(?:beta\d*)?\/(?:completions|responses)|\/deployments\/[^/]+\/(?:chat\/completions|completions|responses)|:(?:stream)?generateContent|\/converse(?:-stream)?)$/i;

function parseNonNegativeInt(value, name, ErrorClass = Error) {
  if (value === undefined || value === null) return undefined;
  const parsed = Number(value);
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    (typeof value === 'string' && !/^(?:0|[1-9]\d*)$/.test(value)) ||
    !Number.isSafeInteger(parsed) ||
    parsed < 0
  )
    throw new ErrorClass(`${name} must be a non-negative safe integer`);
  return parsed;
}

function parsePositiveInt(value, name, ErrorClass = Error) {
  const parsed = parseNonNegativeInt(value, name, ErrorClass);
  if (parsed === 0) throw new ErrorClass(`${name} must be a positive safe integer`);
  return parsed;
}

/** Validate and resolve HTTP 429 backoff settings from `env`. */
export function parseRateLimitRetryConfig(env = process.env, ErrorClass = Error) {
  const maxWaitMs =
    parseNonNegativeInt(
      env?.FARMSLOT_PI_429_MAX_WAIT_MS,
      'FARMSLOT_PI_429_MAX_WAIT_MS',
      ErrorClass,
    ) ?? DEFAULT_429_MAX_WAIT_MS;
  const baseDelayMs =
    parsePositiveInt(
      env?.FARMSLOT_PI_429_BASE_DELAY_MS,
      'FARMSLOT_PI_429_BASE_DELAY_MS',
      ErrorClass,
    ) ?? DEFAULT_429_BASE_DELAY_MS;
  const maxDelayMs =
    parsePositiveInt(
      env?.FARMSLOT_PI_429_MAX_DELAY_MS,
      'FARMSLOT_PI_429_MAX_DELAY_MS',
      ErrorClass,
    ) ?? DEFAULT_429_MAX_DELAY_MS;
  return { maxWaitMs, baseDelayMs, maxDelayMs };
}

/** Parse `retry-after-ms` or `retry-after` (seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(headers, now = Date.now) {
  if (!headers || typeof headers.get !== 'function') return undefined;
  const msHeader = headers.get('retry-after-ms');
  if (msHeader !== null && msHeader !== undefined && msHeader.trim() !== '') {
    const ms = Number.parseFloat(msHeader);
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null && retryAfter !== undefined && retryAfter.trim() !== '') {
    const trimmed = retryAfter.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const seconds = Number.parseFloat(trimmed);
      if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    }
    const target = Date.parse(trimmed);
    if (Number.isFinite(target)) return Math.max(0, target - now());
  }
  return undefined;
}

/** True when a 429 body indicates permanent quota/budget/billing exhaustion rather than load. */
export function isPermanentRateLimitBody(text) {
  return typeof text === 'string' && text.length > 0 && PERMANENT_429_PATTERN.test(text);
}

function requestMethod(input, options) {
  if (typeof options?.method === 'string' && options.method.trim()) {
    return options.method.trim().toUpperCase();
  }
  if (typeof Request === 'function' && input instanceof Request) {
    return input.method.toUpperCase();
  }
  return 'GET';
}

function requestUrl(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (typeof Request === 'function' && input instanceof Request) return input.url;
  return '';
}

function looksLikeJsonRpcBody(body) {
  return typeof body === 'string' && /"jsonrpc"\s*:/i.test(body);
}

async function hasJsonRpcRequestBody(input, options) {
  if (looksLikeJsonRpcBody(options?.body)) return true;
  if (
    options?.body === undefined &&
    typeof Request === 'function' &&
    input instanceof Request &&
    !input.bodyUsed
  ) {
    try {
      return looksLikeJsonRpcBody(await input.clone().text());
    } catch {
      return false;
    }
  }
  return false;
}

/** True when `input`/`options` targets a model inference POST endpoint (never MCP/JSON-RPC). */
export function isModelInferenceRequest(input, options = {}) {
  if (requestMethod(input, options) !== 'POST') return false;
  if (looksLikeJsonRpcBody(options?.body)) return false;
  const rawUrl = requestUrl(input);
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (pathname.endsWith('/messages') && parsed.searchParams.has('sessionId')) return false;
    return MODEL_INFERENCE_PATH_PATTERN.test(pathname);
  } catch {
    return false;
  }
}

function createAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  return error;
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function nextRetryDelayMs({
  attempt,
  remainingWaitMs,
  maxWaitMs,
  baseDelayMs,
  maxDelayMs,
  serverRetryAfterMs,
  random,
}) {
  if (serverRetryAfterMs !== undefined) {
    // Refuse long server-requested waits (e.g. hourly quota resets) instead of hanging the turn.
    if (serverRetryAfterMs > maxWaitMs || serverRetryAfterMs > remainingWaitMs) return undefined;
    return Math.max(0, Math.ceil(serverRetryAfterMs));
  }
  if (remainingWaitMs <= 0) return undefined;
  const expDelay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
  const jitter = 0.85 + random() * 0.15;
  return Math.min(Math.max(1, Math.round(expDelay * jitter)), remainingWaitMs);
}

async function shouldRetry429Response(response) {
  if (!response || response.status !== 429) return false;
  const shouldRetryHeader = response.headers?.get?.('x-should-retry');
  if (shouldRetryHeader?.toLowerCase() === 'false') return false;
  try {
    const bodyText = await response.clone().text();
    if (isPermanentRateLimitBody(bodyText)) return false;
  } catch {
    // If cloning or reading fails, fall back to header-only retry decision.
  }
  return true;
}

/**
 * Wrap `fetchImpl` to retry transient HTTP 429 model-inference POST responses with one shared
 * cumulative backoff budget per turn, honoring `Retry-After` / `retry-after-ms`,
 * `x-should-retry: false`, Pi's terminal quota/budget classifications, and `AbortSignal`.
 * Exposes `.reset()` so extension lifecycle hooks (`agent_start`/`input`) start a fresh budget.
 */
export function retryTransientRateLimitFetch(fetchImpl, options = {}) {
  if (typeof fetchImpl !== 'function') return fetchImpl;
  if (fetchImpl[RATE_LIMIT_FETCH_MARKER]) return fetchImpl;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_429_MAX_WAIT_MS;
  if (maxWaitMs <= 0) {
    const passthrough = (input, init) => fetchImpl(input, init);
    passthrough.reset = () => {};
    return passthrough;
  }
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_429_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_429_MAX_DELAY_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_429_MAX_RETRIES;
  const sleepImpl = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const shouldRetryRequest = options.shouldRetryRequest ?? isModelInferenceRequest;
  const onRetry = options.onRetry;

  // Shared cumulative budget resets only on a non-429 response or explicit turn `.reset()`,
  // preventing Pi's outer auto-retry from multiplying this wait even when maxWaitMs is short.
  let cumulativeWaitMs = 0;

  const wrapped = async (input, init = {}) => {
    if (!shouldRetryRequest(input, init) || (await hasJsonRpcRequestBody(input, init)))
      return fetchImpl(input, init);
    const isRequestObj = typeof Request === 'function' && input instanceof Request;
    if (isRequestObj && input.bodyUsed) return fetchImpl(input, init);
    const signal = init?.signal ?? (isRequestObj ? input.signal : undefined);

    for (let attempt = 0; ; attempt += 1) {
      const attemptInput = isRequestObj ? input.clone() : input;
      const response = await fetchImpl(attemptInput, init);
      if (response?.status !== 429) {
        cumulativeWaitMs = 0;
        return response;
      }
      // Return terminal/budget-exhausted 429 responses verbatim without altering status codes;
      // the shared cumulative budget ensures any upstream retry does not sleep again.
      if (attempt >= maxRetries || !(await shouldRetry429Response(response))) return response;
      const serverRetryAfterMs = parseRetryAfterMs(response.headers, now);
      const remainingWaitMs = maxWaitMs - cumulativeWaitMs;
      const delayMs = nextRetryDelayMs({
        attempt,
        remainingWaitMs,
        maxWaitMs,
        baseDelayMs,
        maxDelayMs,
        serverRetryAfterMs,
        random,
      });
      if (delayMs === undefined) return response;
      // Release the discarded 429 body stream before sleeping so sockets do not leak.
      response.body?.cancel?.().catch(() => {});
      cumulativeWaitMs += delayMs;
      onRetry?.({
        attempt: attempt + 1,
        delayMs,
        waitedMs: cumulativeWaitMs,
        maxWaitMs,
        status: 429,
        ...(serverRetryAfterMs !== undefined ? { serverRetryAfterMs } : {}),
      });
      await sleepImpl(delayMs, signal);
    }
  };
  wrapped.reset = () => {
    cumulativeWaitMs = 0;
  };
  wrapped[RATE_LIMIT_FETCH_MARKER] = true;
  return wrapped;
}
