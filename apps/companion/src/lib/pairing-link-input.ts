export type PairingLinkInput = { ok: true; payload: string } | { ok: false; message: string };

// Production, preview and development builds each register a scheme; the payload is the same.
const PAIRING_LINK = /farmslot(?:-preview|-development)?:\/\/\/?pair\/?\?(.*)/is;
// Percent-encoded JSON uses only [A-Za-z0-9._~%-] and ends with its closing brace, %7D. Whatever
// follows the last one belongs to the message around the link, such as a full stop.
const ENCODED_PAYLOAD = /(?:^|&)payload=([\w.~%-]*%7D)/i;
const NOT_A_LINK =
  'That is not a Farmslot pairing link. It starts with farmslot://pair?payload= and comes from Command Center or `farmslot pair --link`.';
const DAMAGED = 'This pairing link is incomplete or damaged. Copy the whole link again.';

/**
 * Reads the pairing payload out of pasted text: a link, a link inside a message, a link that a mail
 * or terminal wrapped over several lines, or the bare QR payload.
 */
export function readPairingLinkInput(text: string): PairingLinkInput {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, message: 'Paste a pairing link first.' };
  if (trimmed.startsWith('{')) return checkedPayload(trimmed);

  // The encoded payload has no whitespace, so any inside a link comes from wrapping.
  const query = PAIRING_LINK.exec(trimmed.replace(/\s+/g, ''))?.[1];
  if (query === undefined) return { ok: false, message: NOT_A_LINK };
  const encoded = ENCODED_PAYLOAD.exec(query)?.[1];
  if (!encoded) return { ok: false, message: DAMAGED };
  let payload: string;
  try {
    payload = decodeURIComponent(encoded);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return { ok: false, message: DAMAGED };
  }
  return checkedPayload(payload);
}

/** Enough to tell a whole payload from a cut one; pairing itself validates every profile in it. */
function checkedPayload(payload: string): PairingLinkInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { ok: false, message: DAMAGED };
  }
  const valid =
    typeof parsed === 'object' &&
    parsed !== null &&
    'type' in parsed &&
    parsed.type === 'farmslot.gateway-pairing.v1';
  return valid ? { ok: true, payload } : { ok: false, message: DAMAGED };
}
