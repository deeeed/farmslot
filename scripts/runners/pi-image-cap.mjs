// Re-export the shared Pi media/frame capper and transient HTTP 429 retry helper.
// Installed observability bundles place the shared helpers beside this file in `bin/`.
import { existsSync } from 'node:fs';

const mediaCapModule = await import(
  existsSync(new URL('./pi-media-cap.mjs', import.meta.url))
    ? './pi-media-cap.mjs'
    : '../../packages/agent-runtime/scripts/pi-media-cap.mjs'
);
const rateLimitModule = await import(
  existsSync(new URL('./pi-rate-limit-retry.mjs', import.meta.url))
    ? './pi-rate-limit-retry.mjs'
    : '../../packages/agent-runtime/scripts/pi-rate-limit-retry.mjs'
);

export const {
  applyGlobalMaxImages,
  assertMaxImageBytes,
  assertMediaCapSettings,
  capContextImages,
  countImageFrames,
  countVideoFrames,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_IMAGES,
  formatImageCapRecord,
  IMAGE_OMITTED,
  imageBlockBytes,
  imageCapReportKey,
  isImageBlock,
  isMediaBlock,
  isVideoBlock,
  parseConfiguredModelLimits,
  parseMaxImageBytes,
  parsePositiveInteger,
  parseReasoningSetting,
  resolveGlobalMaxImages,
  resolveImageByteLimits,
  resolveMaxImageBytes,
  resolveProviderMediaCaps,
  VIDEO_OMITTED,
} = mediaCapModule;

export const {
  DEFAULT_429_BASE_DELAY_MS,
  DEFAULT_429_MAX_DELAY_MS,
  DEFAULT_429_MAX_RETRIES,
  DEFAULT_429_MAX_WAIT_MS,
  isModelInferenceRequest,
  isPermanentRateLimitBody,
  parseRateLimitRetryConfig,
  parseRetryAfterMs,
  RATE_LIMIT_FETCH_MARKER,
  retryTransientRateLimitFetch,
} = rateLimitModule;

/** Validate both image cap and HTTP 429 retry settings from `env` at extension load time. */
export function assertPiRequestGuardSettings(env = process.env, ErrorClass = Error) {
  assertMaxImageBytes(env, ErrorClass);
  resolveGlobalMaxImages(env, ErrorClass);
  parseRateLimitRetryConfig(env, ErrorClass);
}
