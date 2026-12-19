// What an evidence bundle must never carry (ADR-082): the farm's own addresses and paths.

const LOCAL_PATH =
  /(?<![\w.~/-])\/(?:Users\/[^/\s]+|home\/[^/\s]+\/[^/\s]+|root\/[^/\s]+|private\/[^/\s]+|(?:var|tmp|opt|srv|mnt|etc|usr|Volumes|Library|Applications)\/[^/\s]+)|\bfile:\/\/|\b[A-Za-z]:\\\w/u;
const GATEWAY_URL = /\b(?:wss?|farmslot):\/\/[^\s]/iu;
const PRIVATE_HOST =
  '(?:localhost|127(?:\\.\\d{1,3}){3}|0\\.0\\.0\\.0|\\[[0-9a-f:]*\\]|10(?:\\.\\d{1,3}){3}|192\\.168(?:\\.\\d{1,3}){2}|172\\.(?:1[6-9]|2\\d|3[01])(?:\\.\\d{1,3}){2}|[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:local|lan|internal|ts\\.net))';
const PRIVATE_ORIGIN = new RegExp(
  `\\bhttps?://(?:[^\\s/@]+@)?${PRIVATE_HOST}(?::\\d{1,5})?(?![\\w.-])`,
  'giu',
);

/** Why this text cannot leave the farm, or null. Never includes the text itself. */
export function privateEvidenceTextIssue(text: string): string | null {
  if (LOCAL_PATH.test(text)) return 'an absolute local path';
  if (GATEWAY_URL.test(text)) return 'a gateway URL';
  return text.search(PRIVATE_ORIGIN) >= 0 ? 'a private network URL' : null;
}

/** An app under test lives on a local origin; its route stays readable without the host. */
export function redactPrivateOrigins(text: string): string {
  return text.replace(PRIVATE_ORIGIN, '[REDACTED:local-url]');
}
