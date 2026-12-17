// Pi extension Farmslot loads into native Pi sessions (`pi --mode rpc`):
// 1. Default 600-second (10-minute) timeout for bash tool calls without an explicit timeout.
// 2. Context media capping (`context_with_system`) enforcing per-message/per-request image and
//    video-frame caps (`inputLimits.images`, `FARMSLOT_PI_*_MAX_IMAGES`, `FARMSLOT_PI_*_MODEL_LIMITS`)
//    and encoded payload byte caps (`FARMSLOT_PI_MAX_IMAGE_BYTES`, `inputLimits.imageBytes`).
// 3. Transient HTTP 429 concurrency backoff on model POST requests with `Retry-After` support.
// 4. Tool result sanitization before persistence and the next provider request.
// 5. Blocking re-reads of an unchanged image past `FARMSLOT_PI_MAX_IMAGE_REREADS` (default 3).
import { createImageRereadGuard } from './pi-image-reread-guard.mjs';
import {
  assertMediaCapSettings,
  capContextImages,
  formatImageCapRecord,
  imageCapReportKey,
  resolveProviderMediaCaps,
} from './pi-media-cap.mjs';
import {
  parseRateLimitRetryConfig,
  RATE_LIMIT_FETCH_MARKER,
  retryTransientRateLimitFetch,
} from './pi-rate-limit-retry.mjs';
import { sanitizeToolResultEvent } from './pi-tool-output-sanitize.mjs';

export const PI_BASH_TIMEOUT_SECONDS = 600;

export default function piBashTimeout(pi) {
  assertMediaCapSettings(process.env);
  const retryConfig = parseRateLimitRetryConfig(process.env);

  const originalFetch = globalThis.fetch;
  let wrappedFetch;
  if (
    typeof originalFetch === 'function' &&
    !originalFetch[RATE_LIMIT_FETCH_MARKER] &&
    retryConfig.maxWaitMs > 0
  ) {
    wrappedFetch = retryTransientRateLimitFetch(originalFetch, retryConfig);
    globalThis.fetch = wrappedFetch;
  }

  const imageRereads = createImageRereadGuard();
  pi.on('tool_call', (event, ctx) => {
    if (event.toolName === 'bash' && event.input.timeout === undefined)
      event.input.timeout = PI_BASH_TIMEOUT_SECONDS;
    return imageRereads.check(event, ctx?.cwd);
  });
  pi.on('tool_result', sanitizeToolResultEvent);

  let reportedDrop = '';
  pi.on('context_with_system', (event, ctx) => {
    const capped = capContextImages(event.messages, resolveProviderMediaCaps(ctx?.model));
    if (!capped) {
      reportedDrop = '';
      return undefined;
    }
    const record = formatImageCapRecord(capped);
    const key = imageCapReportKey(record);
    if (key !== reportedDrop) {
      pi.appendEntry?.('farmslot-image-cap', record);
      if (ctx?.hasUI === false) console.error('[farmslot-pi] image cap', JSON.stringify(record));
      reportedDrop = key;
    }
    return { messages: capped.messages };
  });

  pi.on('input', () => {
    wrappedFetch?.reset?.();
  });

  pi.on('session_shutdown', () => {
    imageRereads.clear();
    if (wrappedFetch && globalThis.fetch === wrappedFetch) globalThis.fetch = originalFetch;
  });
}
