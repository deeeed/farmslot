// Providers and HTTP gateways can refuse a request carrying too many images or too large a body
// (413 Request Entity Too Large). Pi records such caps in the model catalog (`inputLimits`) but
// does not trim history against them, so the oldest images give way to a short note.

/** Default cap on total encoded image payload bytes per request (12 MiB). */
export const DEFAULT_MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/** Stands in for an image dropped from the request. */
export const IMAGE_OMITTED = "[image omitted: an older image over this model's image limit]";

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
 * Effective encoded image byte cap for a request:
 * 1. `FARMSLOT_PI_MAX_IMAGE_BYTES` env override (`0` disables the byte cap).
 * 2. `model.inputLimits.imageBytes` model override (`0` disables the byte cap).
 * 3. `DEFAULT_MAX_IMAGE_BYTES` (12 MiB default for all models).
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
  const rawReq = model?.inputLimits?.maxRequestBytes;
  const maxRequestBytes = Number.isInteger(rawReq) && rawReq > 0 ? rawReq : undefined;
  return {
    maxBytes: resolveMaxImageBytes(model, env, ErrorClass),
    ...(maxRequestBytes !== undefined ? { maxRequestBytes } : {}),
  };
}

/** Encoded payload byte length of an image content block (`block.data` or `block.source.data`). */
export function imageBlockBytes(block) {
  const raw = block?.data ?? block?.source?.data;
  // Base64 image data is ASCII, so string length matches its encoded UTF-8 byte count in O(1).
  if (typeof raw === 'string') return raw.length;
  if (raw instanceof Uint8Array) return raw.byteLength;
  return 0;
}

/** Estimate serialized non-image bytes in `messages` (text, system sections, and JSON framing). */
function nonImageBytes(messages) {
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
        if (block.type === 'image') bytes += 64;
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
    const available = maxRequestBytes - nonImageBytes(messages) - reserve;
    if (available <= 0) dropAllForRequestBudget = true;
    else byteCap = byteCap === undefined ? available : Math.min(byteCap, available);
  }
  return { byteCap, dropAllForRequestBudget };
}

function dropOverByteCap(remaining, byteCap, drop) {
  const totalBytes = remaining.reduce((sum, entry) => sum + entry.bytes, 0);
  if (totalBytes <= byteCap) return;
  const batch = Math.max(1, Math.floor(byteCap / 5));
  const targetDrop = Math.ceil((totalBytes - byteCap) / batch) * batch;
  let droppedBytes = 0;
  for (let i = 0; i < remaining.length - 1; i++) {
    // Once within byteCap, stop once the batch target is met or if the next fitting image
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

/**
 * Messages with their oldest image blocks replaced by a note, so each provider message holds at
 * most `perMessage` images, the request at most `perRequest` images, and the kept encoded image
 * payloads at most `maxBytes` bytes (further bounded by `maxRequestBytes` minus non-image request
 * overhead when declared). Pi sends consecutive tool results as one provider message, so they
 * share one per-message count. Over `perRequest` or `maxBytes`, images go in batches of a fifth
 * of the cap: the trimmed prefix, and the provider's prompt cache, then stay the same until that
 * much more image volume arrives. Undefined when nothing is over.
 */
export function capContextImages(
  messages,
  { perRequest, perMessage, maxBytes, maxRequestBytes } = {},
) {
  const { byteCap, dropAllForRequestBudget } = resolveEffectiveByteBudget(
    messages,
    maxBytes,
    maxRequestBytes,
  );
  const trackBytes = byteCap !== undefined || dropAllForRequestBudget;
  if (perRequest === undefined && perMessage === undefined && !trackBytes) return undefined;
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
      if (block?.type !== 'image') return;
      const bytes = trackBytes ? imageBlockBytes(block) : 0;
      const entry = { key: `${m}:${b}`, bytes };
      all.push(entry);
      // Drop individually oversized images before count limits so they do not evict fitting ones.
      if (dropAllForRequestBudget || (byteCap !== undefined && bytes > byteCap))
        drop.add(entry.key);
      else group.push(entry);
    });
  });
  const kept = [];
  for (const group of groups) {
    const over = perMessage === undefined ? 0 : Math.max(0, group.length - perMessage);
    group.slice(0, over).forEach((entry) => drop.add(entry.key));
    kept.push(...group.slice(over));
  }
  let remaining = kept;
  if (perRequest !== undefined && remaining.length > perRequest) {
    const batch = Math.max(1, Math.floor(perRequest / 5));
    const count = Math.ceil((remaining.length - perRequest) / batch) * batch;
    remaining.slice(0, count).forEach((entry) => drop.add(entry.key));
    remaining = remaining.slice(count);
  }
  if (byteCap !== undefined) dropOverByteCap(remaining, byteCap, drop);
  if (drop.size === 0) return undefined;
  let totalAllBytes = 0;
  let droppedBytes = 0;
  if (trackBytes) {
    for (const entry of all) {
      totalAllBytes += entry.bytes;
      if (drop.has(entry.key)) droppedBytes += entry.bytes;
    }
  }
  const note = { type: 'text', text: IMAGE_OMITTED };
  return {
    dropped: drop.size,
    images: all.length,
    ...(trackBytes ? { droppedBytes, bytes: totalAllBytes } : {}),
    messages: messages.map((message, m) =>
      Array.isArray(message?.content) && message.content.some((_, b) => drop.has(`${m}:${b}`))
        ? {
            ...message,
            content: message.content.map((block, b) => (drop.has(`${m}:${b}`) ? note : block)),
          }
        : message,
    ),
  };
}
