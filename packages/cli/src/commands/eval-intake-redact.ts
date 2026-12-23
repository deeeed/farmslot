// eval-intake-redact.ts — take credentials out of ticket text before it is printed or stored
import { TraceScrubber } from '@farmslot/trace-scrubber';

/** A signed or keyed link carries its credential in the query, which has no fixed shape. */
const SECRET_PARAMETER =
  /([?&#;](?:[\w-]*(?:token|secret|password|passwd|signature|credential|api[_-]?key|access[_-]?key)|sig|auth|key|jwt)=)[^&#\s<>"'|\])}]+/gi;

/** The credential after an authorization scheme: one token, or the `name="value"` list of Digest. */
const AUTHORIZATION =
  /(\bauthorization["']?\s*[:=]\s*["']?(?:basic|bearer|token|digest|negotiate|apikey|aws4-hmac-sha256)\s+)(?:[\w-]+=(?:"[^"\n]*"|[^\s,"']+)(?:,\s*)?|[^\s"',]+)+/gi;
/** A header or option whose whole value is the credential. */
const SECRET_HEADER =
  /(\b(?:x-[\w-]*(?:key|token|secret|auth)|api-?key)["']?\s*:\s*["']?)[^\s"',]+|(\b(?:set-)?cookie["']?\s*:\s*["']?)(?:\\"[^"\n]*"|(?<==)"[^"\n]*"|(?<==)'[^'\n]*'|[^"'\n])+|((?:^|\s)(?:-u|--(?:proxy-)?user)[\s=]*["']?[^\s:"']+:)[^\s"']+/gim;
const BASIC = /\b(basic\s+)([a-z0-9+/_-]{4,}={0,2})/gi;

/** `Basic` without its header name: the value decodes to a printable `user:password`. */
function isLogin(value: string): boolean {
  return /^[\x20-\x7e]*:[\x20-\x7e]*$/.test(Buffer.from(value, 'base64').toString('utf8'));
}

/**
 * Known token shapes, private keys, logins in URLs and headers, secret variables, emails and home
 * paths.
 */
export function redactCredentials(text: string): string {
  const scrubber = new TraceScrubber({ secretValues: [], usernames: [], machines: [] });
  const headers = text
    .replace(AUTHORIZATION, '$1[REDACTED]')
    .replace(SECRET_HEADER, '$1$2$3[REDACTED]')
    .replace(BASIC, (match, scheme: string, value: string) =>
      isLogin(value) ? `${scheme}[REDACTED]` : match,
    );
  return scrubber.plain(headers).replace(SECRET_PARAMETER, '$1[REDACTED]');
}
