const MAX_ERROR_BODY_BYTES = 4096;
const MAX_ERROR_MESSAGE_CHARS = 280;
const HTML_CONTENT_TYPE_RE = /\b(?:text\/html|application\/xhtml\+xml)\b/i;
const HTML_DOCUMENT_RE = /^<(?:!doctype|html|head|body|title|h1|p|div)\b/i;

async function readBoundedResponseText(response: Response): Promise<string> {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return (await response.text()).slice(0, MAX_ERROR_BODY_BYTES);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = MAX_ERROR_BODY_BYTES - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
    }
  } finally {
    await reader.cancel();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

/**
 * Extract a bounded, operator-readable plain-text error explanation from a non-OK
 * artifact HTTP response, falling back to `HTTP <status>` only when the body is
 * empty, unreadable, or an HTML error page.
 */
export async function readArtifactErrorMessage(
  response: Response,
  fallback = `HTTP ${response.status}`,
): Promise<string> {
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (HTML_CONTENT_TYPE_RE.test(contentType)) return fallback;
  try {
    const raw = await readBoundedResponseText(response);
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    if (!cleaned || HTML_DOCUMENT_RE.test(cleaned)) return fallback;
    return cleaned.length > MAX_ERROR_MESSAGE_CHARS
      ? `${cleaned.slice(0, MAX_ERROR_MESSAGE_CHARS - 1).trimEnd()}…`
      : cleaned;
  } catch {
    return fallback;
  }
}
