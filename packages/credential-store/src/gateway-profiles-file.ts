// The client gateway profiles file (`<node config>/gateways.json`, ADR-036): its format and what it
// keeps secret. The CLI reads and writes it; the trace scrubber reads its credentials.
import {
  type GatewayAuthMode,
  parsePersonSessionAuth,
  type PersonSessionAuth,
} from '@farmslot/protocol';

export interface GatewayProfile {
  url: string;
  /** Auth mode the credential belongs to; absent until login. */
  authMode?: Exclude<GatewayAuthMode, 'none'>;
  /** Pairing/auth credential; never printed in logs or --json output. */
  secret?: string;
  personSession?: PersonSessionAuth;
}

export interface GatewayProfilesFile {
  active?: string;
  gateways: Record<string, GatewayProfile>;
}

// Names the file (and the profile) but never echoes its contents: the store
// holds credentials, and a JSON.parse message quotes the input around the error.
function invalidProfilesFile(path: string, detail: string): Error {
  return new Error(`Invalid gateway profiles file: ${path} — ${detail}; fix or remove it`);
}

/** The profiles in `raw`, validated; a malformed file or profile throws without its contents. */
export function parseGatewayProfilesFile(raw: string, path: string): GatewayProfilesFile {
  let parsed: GatewayProfilesFile;
  try {
    parsed = JSON.parse(raw) as GatewayProfilesFile;
  } catch {
    throw invalidProfilesFile(path, 'not valid JSON');
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof parsed.gateways !== 'object' ||
    parsed.gateways === null ||
    Array.isArray(parsed.gateways)
  ) {
    throw invalidProfilesFile(path, 'expected a "gateways" object');
  }
  for (const [name, profile] of Object.entries(parsed.gateways as Record<string, unknown>)) {
    const p = profile as Partial<Record<keyof GatewayProfile, unknown>> | null;
    if (
      typeof p !== 'object' ||
      p === null ||
      typeof p.url !== 'string' ||
      (p.authMode !== undefined && p.authMode !== 'token' && p.authMode !== 'password') ||
      (p.secret !== undefined && typeof p.secret !== 'string') ||
      (p.personSession !== undefined &&
        (!parsePersonSessionAuth(p.personSession) || p.secret !== undefined))
    ) {
      throw invalidProfilesFile(path, `profile '${name}' is malformed`);
    }
  }
  return { active: parsed.active, gateways: parsed.gateways ?? {} };
}

/** Every credential the profiles persist: pairing secrets and person-session refresh tokens. */
export function gatewayProfileCredentials(profiles: GatewayProfilesFile): string[] {
  return Object.values(profiles.gateways).flatMap((profile) => [
    ...(profile.secret ? [profile.secret] : []),
    ...(profile.personSession ? [profile.personSession.refreshToken] : []),
  ]);
}
