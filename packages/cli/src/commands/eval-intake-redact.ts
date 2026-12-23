// eval-intake-redact.ts — take credentials out of ticket text before it is printed or stored
import { TraceScrubber } from '@farmslot/trace-scrubber';

/** A signed or keyed link carries its credential in the query, which has no fixed shape. */
const SECRET_PARAMETER =
  /([?&#;](?:[\w-]*(?:token|secret|password|passwd|signature|credential|api[_-]?key|access[_-]?key)|sig|auth|key|jwt)=)[^&#\s<>"'|\])}]+/gi;

/** Known token shapes, private keys, logins in URLs, secret variables, emails and home paths. */
export function redactCredentials(text: string): string {
  const scrubber = new TraceScrubber({ secretValues: [], usernames: [], machines: [] });
  return scrubber.plain(text).replace(SECRET_PARAMETER, '$1[REDACTED]');
}
