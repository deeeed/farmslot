import type { EvidenceScrubber } from '@farmslot/adapter-sdk/evidence';
import { resolveReportedFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { loadProfiles, profilesPath } from '../gateway-profiles.js';

import { type ScrubInputs, type ScrubRule, TraceScrubber } from './scrub.js';
import { traceScrubInputs } from './scrub-inputs.js';

/** Bump when a rule changes what a bundle may hold. */
const SCRUBBER_VERSION = 1;

/** A credential refuses the bundle. Names, addresses and machines are replaced in place. */
const SECRET_RULES: readonly ScrubRule[] = [
  'secret-value',
  'token',
  'private-key',
  'dsn',
  'secret-variable',
];

/** The run trace scrubber (ADR-039 Amendment 10) as the evidence builder's text gate. */
export function scrubberFor(
  inputs: ScrubInputs,
  gatewayUrls: readonly string[] = [],
): EvidenceScrubber {
  // A gateway can sit on an ordinary DNS name, which no pattern tells from a public site.
  const gateways = gatewayUrls
    .filter((url) => URL.canParse(url))
    .map((url) => new URL(url).host.toLowerCase());
  return {
    name: 'traces-export',
    version: SCRUBBER_VERSION,
    scrub(value) {
      const scrubber = new TraceScrubber(inputs);
      const text = scrubber.text(value);
      const lower = value.toLowerCase();
      const secret =
        SECRET_RULES.find((rule) => scrubber.counts.has(rule)) ??
        (gateways.some((host) => lower.includes(`//${host}`)) ? 'gateway-url' : undefined);
      return { text, ...(secret ? { secret } : {}) };
    },
  };
}

/** Reads this host's secrets, users and machine names, so none of them reaches a bundle. */
export async function evidenceScrubber(): Promise<EvidenceScrubber> {
  const paths = resolveReportedFarmPaths({ role: 'gateway', env: process.env });
  const profiles = profilesPath(process.env);
  return scrubberFor(
    await traceScrubInputs({ home: paths.home, pool: paths.pool, profiles }),
    Object.values(loadProfiles(profiles).gateways).map((profile) => profile.url),
  );
}
