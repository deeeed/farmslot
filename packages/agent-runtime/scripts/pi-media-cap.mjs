// Providers and HTTP gateways can refuse a request carrying too many images/video frames or too
// large a body (413 Request Entity Too Large / 429 in-flight vision concurrency limits). Pi keeps
// every media block in history, so older media and oversized multi-frame/video blocks give way to
// a short note while the session transcript preserves the originals.
import {
  countImageFrames,
  countVideoFrames,
  isImageBlock,
  isMediaBlock,
  isVideoBlock,
  mediaBlockBytes,
} from './pi-media-frames.mjs';

export { countImageFrames, countVideoFrames, isImageBlock, isMediaBlock, isVideoBlock };

/** Default cap on total encoded media payload bytes per request (1 MiB). */
export const DEFAULT_MAX_IMAGE_BYTES = 1024 * 1024;

/** Default cap on image frames per request when no model or provider limit is configured. */
export const DEFAULT_MAX_IMAGES = 4;

/** Stands in for an image dropped from the request. */
export const IMAGE_OMITTED =
  "[image omitted: trimmed by this model's image count or size limit. Do not re-read unchanged " +
  'images in a loop; use your notes if you already saw it, or read fewer or smaller images at once]';

/** Stands in for a video block stripped or dropped from the request. */
export const VIDEO_OMITTED = "[video omitted: video content exceeds this model's media limit]";

/** Encoded payload byte length of an image or video content block. */
export const imageBlockBytes = mediaBlockBytes;

/**
 * Validate a non-negative integer byte cap from env/config.
 * Returns `undefined` when unset, `0` when explicitly disabled, or the positive byte limit.
 */
export function parseMaxImageBytes(
  value,
  name = 'FARMSLOT_PI_MAX_IMAGE_BYTES',
  ErrorClass = Error,
) {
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

/** Validate `FARMSLOT_PI_MAX_IMAGE_BYTES` from `env` at extension load time. */
export function assertMaxImageBytes(env = process.env, ErrorClass = Error) {
  parseMaxImageBytes(env?.FARMSLOT_PI_MAX_IMAGE_BYTES, 'FARMSLOT_PI_MAX_IMAGE_BYTES', ErrorClass);
}

/**
 * Validate a non-negative integer global per-request image count cap (`FARMSLOT_PI_MAX_IMAGES`).
 * Returns `undefined` when unset, `0` when explicitly disabling the default count cap, or the
 * positive image limit.
 */
export function resolveGlobalMaxImages(env = process.env, ErrorClass = Error) {
  return parseMaxImageBytes(env?.FARMSLOT_PI_MAX_IMAGES, 'FARMSLOT_PI_MAX_IMAGES', ErrorClass);
}

/**
 * Resolve effective per-request image cap from a declared model/provider cap, an optional global
 * `FARMSLOT_PI_MAX_IMAGES` override (`0` disables the default fallback), and `DEFAULT_MAX_IMAGES`.
 */
export function applyGlobalMaxImages(perRequest, env = process.env, ErrorClass = Error) {
  const globalCap = resolveGlobalMaxImages(env, ErrorClass);
  if (globalCap === 0) return perRequest;
  if (globalCap !== undefined) {
    return perRequest === undefined ? globalCap : Math.min(perRequest, globalCap);
  }
  return perRequest ?? DEFAULT_MAX_IMAGES;
}

/** Validate a positive safe integer setting from env/config. */
export function parsePositiveInteger(value, name, ErrorClass = Error) {
  if (value === undefined || value === null) return undefined;
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    (typeof value === 'string' && !/^[1-9]\d*$/.test(value)) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) <= 0
  )
    throw new ErrorClass(`${name} must be a positive safe integer`);
  return Number(value);
}

/** Validate a boolean / `1` / `0` / `{ default_enabled }` reasoning setting. */
export function parseReasoningSetting(value, name, ErrorClass = Error) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'object' && typeof value.default_enabled === 'boolean')
    return value.default_enabled;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  throw new ErrorClass(`${name} must be true, false, 1 or 0`);
}

const ALLOWED_MODEL_LIMIT_KEYS = new Set(['contextWindow', 'maxTokens', 'maxImages', 'reasoning']);

/**
 * Parse and strictly validate `FARMSLOT_PI_*_MODEL_LIMITS` so native RPC and terminal workers
 * enforce the exact same schema (rejecting typos such as `maximages`).
 */
export function parseConfiguredModelLimits(raw, name, ErrorClass = Error) {
  if (raw === undefined) return new Map();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ErrorClass(`${name} must be a JSON object keyed by model id`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new ErrorClass(`${name} must be a JSON object keyed by model id`);
  return new Map(
    Object.entries(parsed).map(([id, settings]) => {
      if (
        !settings ||
        typeof settings !== 'object' ||
        Array.isArray(settings) ||
        Object.keys(settings).some((key) => !ALLOWED_MODEL_LIMIT_KEYS.has(key))
      )
        throw new ErrorClass(
          `${name}/${id} must contain contextWindow, maxTokens, maxImages or reasoning`,
        );
      return [
        id,
        {
          contextWindow: parsePositiveInteger(
            settings.contextWindow,
            `${name}/${id} contextWindow`,
            ErrorClass,
          ),
          maxTokens: parsePositiveInteger(
            settings.maxTokens,
            `${name}/${id} maxTokens`,
            ErrorClass,
          ),
          maxImages: parsePositiveInteger(
            settings.maxImages,
            `${name}/${id} maxImages`,
            ErrorClass,
          ),
          reasoning: parseReasoningSetting(
            settings.reasoning,
            `${name}/${id} reasoning`,
            ErrorClass,
          ),
        },
      ];
    }),
  );
}

function resolveProviderKind(provider, env = process.env) {
  if (provider === 'litellm' || provider === 'ollama') return provider;
  const routerId = env?.FARMSLOT_PI_ROUTER_ID || 'router';
  if (provider === 'router' || provider === routerId) return 'router';
  return undefined;
}

/**
 * Effective encoded image/media byte cap for a request:
 * 1. `FARMSLOT_PI_MAX_IMAGE_BYTES` env override (`0` disables the byte cap).
 * 2. `model.inputLimits.imageBytes` model override (`0` disables the byte cap).
 * 3. `DEFAULT_MAX_IMAGE_BYTES` (1 MiB default for all models).
 */
export function resolveMaxImageBytes(model, env = process.env, ErrorClass = Error) {
  const envCap = parseMaxImageBytes(
    env?.FARMSLOT_PI_MAX_IMAGE_BYTES,
    'FARMSLOT_PI_MAX_IMAGE_BYTES',
    ErrorClass,
  );
  if (envCap !== undefined) return envCap === 0 ? undefined : envCap;
  const declared = model?.inputLimits?.imageBytes;
  if (declared !== undefined && declared !== null) {
    if (typeof declared !== 'number' || !Number.isSafeInteger(declared) || declared < 0)
      throw new ErrorClass('inputLimits.imageBytes must be a non-negative safe integer');
    return declared === 0 ? undefined : declared;
  }
  return DEFAULT_MAX_IMAGE_BYTES;
}

/** Effective byte caps (`maxBytes` and optional `maxRequestBytes`) for a model request. */
export function resolveImageByteLimits(model, env = process.env, ErrorClass = Error) {
  const maxBytes = resolveMaxImageBytes(model, env, ErrorClass);
  const rawReq = model?.inputLimits?.maxRequestBytes;
  const maxRequestBytes =
    maxBytes !== undefined && Number.isInteger(rawReq) && rawReq > 0 ? rawReq : undefined;
  return {
    maxBytes,
    ...(maxRequestBytes !== undefined ? { maxRequestBytes } : {}),
  };
}

/** Resolve per-message, per-request frame/image, and byte caps for a model and environment. */
export function resolveProviderMediaCaps(model, env = process.env, ErrorClass = Error) {
  const declared = (value) => (Number.isInteger(value) && value > 0 ? value : undefined);
  const images = model?.inputLimits?.images;
  const caps = {
    perRequest: declared(images?.maxPerRequest),
    perMessage: declared(images?.maxPerMessage),
    ...resolveImageByteLimits(model, env, ErrorClass),
  };
  const kind =
    typeof model?.provider === 'string' && typeof model?.id === 'string'
      ? resolveProviderKind(model.provider, env)
      : undefined;
  if (caps.perRequest === undefined && kind) {
    const prefix = `FARMSLOT_PI_${kind.toUpperCase()}`;
    caps.perRequest =
      parseConfiguredModelLimits(
        env?.[`${prefix}_MODEL_LIMITS`],
        `${prefix}_MODEL_LIMITS`,
        ErrorClass,
      ).get(model.id)?.maxImages ??
      parsePositiveInteger(env?.[`${prefix}_MAX_IMAGES`], `${prefix}_MAX_IMAGES`, ErrorClass);
  }
  caps.perRequest = applyGlobalMaxImages(caps.perRequest, env, ErrorClass);
  return caps;
}

/** Validate media/image cap environment variables at extension load time. */
export function assertMediaCapSettings(env = process.env, ErrorClass = Error) {
  assertMaxImageBytes(env, ErrorClass);
  resolveGlobalMaxImages(env, ErrorClass);
  for (const kind of ['ROUTER', 'LITELLM', 'OLLAMA']) {
    const prefix = `FARMSLOT_PI_${kind}`;
    parsePositiveInteger(env?.[`${prefix}_MAX_IMAGES`], `${prefix}_MAX_IMAGES`, ErrorClass);
    parseConfiguredModelLimits(
      env?.[`${prefix}_MODEL_LIMITS`],
      `${prefix}_MODEL_LIMITS`,
      ErrorClass,
    );
  }
}

/** Estimate serialized non-media bytes in `messages` (text, system sections, and JSON framing). */
function nonMediaBytes(messages) {
  let bytes = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    bytes += 64;
    const content = message.content;
    if (typeof content === 'string') {
      bytes += Buffer.byteLength(content, 'utf8');
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (isMediaBlock(block)) bytes += 64;
        else if (typeof block.text === 'string')
          bytes += 32 + Buffer.byteLength(block.text, 'utf8');
        else if (typeof block.thinking === 'string')
          bytes += 32 + Buffer.byteLength(block.thinking, 'utf8');
        else {
          try {
            bytes += Buffer.byteLength(JSON.stringify(block), 'utf8');
          } catch {
            bytes += 64;
          }
        }
      }
    }
    if (message.sections && typeof message.sections === 'object') {
      for (const value of Object.values(message.sections)) {
        if (typeof value === 'string') bytes += 32 + Buffer.byteLength(value, 'utf8');
      }
    }
  }
  return bytes;
}

function resolveEffectiveByteBudget(messages, maxBytes, maxRequestBytes) {
  const bytesDisabled = maxBytes === 0;
  let byteCap = maxBytes !== undefined && maxBytes > 0 ? maxBytes : undefined;
  let dropAllForRequestBudget = false;
  if (!bytesDisabled && maxRequestBytes !== undefined && maxRequestBytes > 0) {
    const reserve = Math.min(64 * 1024, Math.floor(maxRequestBytes * 0.1));
    const available = maxRequestBytes - nonMediaBytes(messages) - reserve;
    if (available <= 0) dropAllForRequestBudget = true;
    else byteCap = byteCap === undefined ? available : Math.min(byteCap, available);
  }
  return { byteCap, dropAllForRequestBudget };
}

function dropOverPerMessageFrames(group, perMessage, drop) {
  if (perMessage === undefined) return group;
  let groupFrames = group.reduce((sum, entry) => sum + entry.frames, 0);
  if (groupFrames <= perMessage) return group;
  let start = 0;
  while (start < group.length && groupFrames > perMessage) {
    drop.add(group[start].key);
    groupFrames -= group[start].frames;
    start += 1;
  }
  return group.slice(start);
}

function dropOverPerRequestFrames(remaining, perRequest, drop) {
  if (perRequest === undefined) return remaining;
  const totalFrames = remaining.reduce((sum, entry) => sum + entry.frames, 0);
  if (totalFrames <= perRequest) return remaining;
  const batch = Math.max(1, Math.floor(perRequest / 5));
  const targetDrop = Math.ceil((totalFrames - perRequest) / batch) * batch;
  let droppedFrames = 0;
  let start = 0;
  while (start < remaining.length - 1) {
    if (
      totalFrames - droppedFrames <= perRequest &&
      (droppedFrames >= targetDrop || remaining[start].frames > perRequest / 2)
    )
      break;
    drop.add(remaining[start].key);
    droppedFrames += remaining[start].frames;
    start += 1;
  }
  return remaining.slice(start);
}

function dropOverByteCap(remaining, byteCap, drop) {
  const totalBytes = remaining.reduce((sum, entry) => sum + entry.bytes, 0);
  if (totalBytes <= byteCap) return;
  const batch = Math.max(1, Math.floor(byteCap / 5));
  const targetDrop = Math.ceil((totalBytes - byteCap) / batch) * batch;
  let droppedBytes = 0;
  for (let i = 0; i < remaining.length - 1; i++) {
    // Once within byteCap, stop once the batch target is met or if the next fitting item
    // exceeds half the cap (preserving the prior cutoff instead of wiping large recent proof).
    if (
      totalBytes - droppedBytes <= byteCap &&
      (droppedBytes >= targetDrop || remaining[i].bytes > byteCap / 2)
    )
      break;
    drop.add(remaining[i].key);
    droppedBytes += remaining[i].bytes;
  }
}

function collectMediaEntries(messages, limits) {
  const { perRequest, perMessage, byteCap, dropAllForRequestBudget, trackBytes, shouldStripVideo } =
    limits;
  const trackFrames = perRequest !== undefined || perMessage !== undefined;
  const drop = new Set();
  const groups = [];
  const all = [];
  let open;
  let previousRole;
  messages.forEach((message, m) => {
    const role = message?.role;
    // Pi sends a system message that lands among tool results after them, and leaves out an
    // excluded bash execution: neither splits the provider message the results merge into.
    const aside = role === 'system' || (role === 'bashExecution' && message.excludeFromContext);
    let group;
    if (aside) groups.push((group = []));
    else {
      if (role !== 'toolResult' || previousRole !== 'toolResult') groups.push((open = []));
      group = open;
      previousRole = role;
    }
    if (!Array.isArray(message?.content)) return;
    message.content.forEach((block, b) => {
      if (!isMediaBlock(block)) return;
      const video = isVideoBlock(block);
      const bytes = trackBytes ? mediaBlockBytes(block) : 0;
      // Reject stripped videos and byte-oversized payloads before full animation frame scanning
      // so discarded large GIFs/WebPs are never base64-decoded on every turn.
      const preDropped =
        (video && shouldStripVideo) ||
        dropAllForRequestBudget ||
        (byteCap !== undefined && bytes > byteCap);
      const frames = video
        ? (countVideoFrames(block) ?? 1)
        : !preDropped && trackFrames
          ? countImageFrames(block)
          : 1;
      const entry = { key: `${m}:${b}`, kind: video ? 'video' : 'image', bytes, frames };
      all.push(entry);
      const unsendable =
        preDropped ||
        (perMessage !== undefined && frames > perMessage) ||
        (perRequest !== undefined && frames > perRequest);
      if (unsendable) drop.add(entry.key);
      else group.push(entry);
    });
  });
  return { drop, groups, all };
}

/** Compact telemetry record for `farmslot-image-cap` session entries and stderr notices. */
export function formatImageCapRecord(capped) {
  return {
    dropped: capped.dropped,
    images: capped.images,
    ...(capped.frames > capped.images
      ? { frames: capped.frames, droppedFrames: capped.droppedFrames }
      : {}),
    ...(capped.droppedVideos > 0 ? { droppedVideos: capped.droppedVideos } : {}),
  };
}

/** Stable deduplication key for `farmslot-image-cap` reporting per eviction batch. */
export function imageCapReportKey(record) {
  return `${record.dropped}:${record.droppedFrames ?? record.dropped}:${record.droppedVideos ?? 0}`;
}

/**
 * Messages with their oldest media blocks replaced by a note, so each provider message holds at
 * most `perMessage` image/media frames, the request at most `perRequest` frames, and the kept
 * encoded media payloads at most `maxBytes` bytes (further bounded by `maxRequestBytes` minus
 * non-media request overhead when declared). Multi-frame animated images (GIF, APNG, animated
 * WebP) count by their frame count, and video blocks are stripped by default whenever a frame
 * cap is active (`stripVideo` override). Undefined when nothing is over.
 */
export function capContextImages(
  messages,
  { perRequest, perMessage, maxBytes, maxRequestBytes, stripVideo } = {},
) {
  const { byteCap, dropAllForRequestBudget } = resolveEffectiveByteBudget(
    messages,
    maxBytes,
    maxRequestBytes,
  );
  const trackBytes = byteCap !== undefined || dropAllForRequestBudget;
  const shouldStripVideo =
    stripVideo !== undefined
      ? Boolean(stripVideo)
      : perRequest !== undefined || perMessage !== undefined;
  if (perRequest === undefined && perMessage === undefined && !trackBytes && !shouldStripVideo)
    return undefined;
  const { drop, groups, all } = collectMediaEntries(messages, {
    perRequest,
    perMessage,
    byteCap,
    dropAllForRequestBudget,
    trackBytes,
    shouldStripVideo,
  });
  const kept = groups.flatMap((group) => dropOverPerMessageFrames(group, perMessage, drop));
  const remaining = dropOverPerRequestFrames(kept, perRequest, drop);
  if (byteCap !== undefined) dropOverByteCap(remaining, byteCap, drop);
  if (drop.size === 0) return undefined;
  const droppedKinds = new Map();
  let totalAllBytes = 0;
  let droppedBytes = 0;
  let totalFrames = 0;
  let droppedFrames = 0;
  let droppedVideos = 0;
  for (const entry of all) {
    totalFrames += entry.frames;
    if (trackBytes) totalAllBytes += entry.bytes;
    if (drop.has(entry.key)) {
      droppedKinds.set(entry.key, entry.kind);
      droppedFrames += entry.frames;
      if (entry.kind === 'video') droppedVideos += 1;
      if (trackBytes) droppedBytes += entry.bytes;
    }
  }
  const imageNote = { type: 'text', text: IMAGE_OMITTED };
  const videoNote = { type: 'text', text: VIDEO_OMITTED };
  return {
    dropped: drop.size,
    images: all.length,
    frames: totalFrames,
    droppedFrames,
    ...(droppedVideos > 0 ? { droppedVideos } : {}),
    ...(trackBytes ? { droppedBytes, bytes: totalAllBytes } : {}),
    messages: messages.map((message, m) =>
      Array.isArray(message?.content) && message.content.some((_, b) => drop.has(`${m}:${b}`))
        ? {
            ...message,
            content: message.content.map((block, b) => {
              const kind = droppedKinds.get(`${m}:${b}`);
              if (!kind) return block;
              return kind === 'video' ? videoNote : imageNote;
            }),
          }
        : message,
    ),
  };
}
