// ADR-082: the one text scrubber for evidence bundles, in the CLI and in the gateway.
import { type ScrubInputs, type ScrubRule, TraceScrubber } from './scrub.js';

/** Bump when a rule changes what a bundle may hold. */
const SCRUBBER_VERSION = 1;

/** A credential refuses the bundle. Names, addresses and machines are replaced in place. */
export const EVIDENCE_REFUSING_RULES: readonly ScrubRule[] = [
  'secret-value',
  'token',
  'private-key',
  'dsn',
  'secret-variable',
];

/** Structurally the adapter-sdk `EvidenceScrubber`, without depending on the bundle builder. */
export interface EvidenceTextScrubber {
  name: string;
  version: number;
  /** Cleaned text. `secret` names the rule that found a credential or a gateway, and refuses. */
  scrub(text: string): { text: string; secret?: string };
}

/** The run trace scrubber (ADR-039 Amendment 10) as the evidence builder's text gate. */
export function evidenceTextScrubber(
  inputs: ScrubInputs,
  gatewayUrls: readonly string[] = [],
): EvidenceTextScrubber {
  // A gateway can sit on an ordinary DNS name, which no pattern tells from a public site.
  const gateways = gatewayUrls
    .filter((url) => URL.canParse(url))
    .map((url) => new URL(url).host.toLowerCase())
    // A URL with no host (`file:`) would otherwise match every `//`.
    .filter(Boolean);
  return {
    name: 'traces-export',
    version: SCRUBBER_VERSION,
    scrub(value) {
      const scrubber = new TraceScrubber(inputs);
      const text = scrubber.text(value);
      // `text` reads JSON lines value by value and leaves image payloads alone, so a credential
      // in a duplicate key or a data URL would pass it untouched. Credentials are also judged on
      // the raw text, read as plain text.
      const raw = new TraceScrubber(inputs);
      raw.plain(value);
      const lower = value.toLowerCase();
      const secret =
        EVIDENCE_REFUSING_RULES.find((rule) => scrubber.counts.has(rule) || raw.counts.has(rule)) ??
        (gateways.some((host) => lower.includes(`//${host}`)) ? 'gateway-url' : undefined) ??
        // A repeated JSON key hides every value but the last from the key rules: refused.
        (scrubber.duplicateKeyLines ? 'duplicate-json-key' : undefined);
      return { text, ...(secret ? { secret } : {}) };
    },
  };
}
