import type { PairingAuthority, PairingCandidate, Role } from '@farmslot/protocol';

export type PairingAuthorityKind = PairingAuthority['kind'] | '';
export type PairingAuthorityRole = Role | '';

export function pairingAuthorityFromSelection(
  kind: PairingAuthorityKind,
  existingPrincipalId: string,
  newServiceName: string,
  role: PairingAuthorityRole,
): PairingAuthority {
  if (kind === 'existing-principal') {
    const principalId = existingPrincipalId.trim();
    if (!principalId) throw new Error('Enter the existing principal ID for Companion');
    return { kind, principalId };
  }
  if (kind === 'new-service-principal') {
    const displayName = newServiceName.trim();
    if (!displayName) throw new Error('Enter a new Companion service principal name');
    if (!role) throw new Error('Choose the new Companion service principal role');
    return { kind, displayName, roles: [{ role, scope: { kind: 'global' } }] };
  }
  throw new Error('Choose an explicit Companion pairing authority');
}

export function pairingTargetNeedsRemoteListen(target: {
  gatewayUrl: string;
  kind?: PairingCandidate['kind'];
  viaProxy?: boolean;
}): boolean {
  if (target.viaProxy || target.kind === 'public') return false;
  if (target.kind === 'lan' || target.kind === 'tailnet') return true;
  try {
    const url = new URL(target.gatewayUrl);
    if (url.protocol === 'wss:') return false;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.')) {
      return false;
    }
    return url.protocol === 'ws:';
  } catch {
    return false;
  }
}

export function pairingCandidatePort(url: string): number | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'wss:') {
      const host = parsed.hostname.toLowerCase();
      const isLoopback =
        host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.');
      // Remote wss:// URLs (e.g. Tailscale Serve on :7843 or :443) carry the external
      // proxy port, not the gateway's local listen port; let the gateway use its own port.
      if (!isLoopback) return undefined;
    }
    const port = Number(parsed.port);
    return Number.isFinite(port) && port > 0 ? port : undefined;
  } catch {
    // Editable/manual URLs may be incomplete while typing; no port hint is fine.
    return undefined;
  }
}

export function pairingCandidateRank(
  candidate: Pick<PairingCandidate, 'gatewayUrl' | 'kind' | 'viaProxy'>,
): number {
  if (candidate.gatewayUrl.startsWith('wss://')) {
    return candidate.viaProxy || candidate.kind === 'public' ? 0 : 1;
  }
  return candidate.kind === 'lan' ? 2 : 3;
}
