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
  directTls?: boolean;
}): boolean {
  if (target.directTls) return true;
  if (target.viaProxy || target.kind === 'public') return false;
  try {
    const url = new URL(target.gatewayUrl);
    if (url.protocol === 'wss:') return false;
    if (target.kind === 'lan' || target.kind === 'tailnet') return true;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.')) {
      return false;
    }
    return url.protocol === 'ws:';
  } catch {
    return target.kind === 'lan' || target.kind === 'tailnet';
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
  candidate: Pick<PairingCandidate, 'gatewayUrl' | 'kind' | 'viaProxy' | 'directTls'>,
): number {
  if (candidate.gatewayUrl.startsWith('wss://')) {
    return candidate.directTls ? 1 : 0;
  }
  return candidate.kind === 'lan' ? 2 : 3;
}

export interface PairingSelectionState {
  selectedTargetUrls: string[];
  includeLanGateway: boolean;
  includeRemoteGateway: boolean;
}

/**
 * Compute target checkboxes after async `pairing.candidates` finishes.
 * Preserves the operator's manual checkbox choices if they edited selections while loading.
 */
export function resolveRefreshedPairingSelection(params: {
  touched: boolean;
  current: PairingSelectionState;
  defaultTargetUrl: string | undefined;
  lanGatewayUrl: string;
  remoteGatewayUrl: string;
}): PairingSelectionState {
  if (params.touched) return params.current;
  const includeLanGateway = !params.defaultTargetUrl && Boolean(params.lanGatewayUrl.trim());
  const includeRemoteGateway =
    !params.defaultTargetUrl && !includeLanGateway && Boolean(params.remoteGatewayUrl.trim());
  return {
    selectedTargetUrls: params.defaultTargetUrl ? [params.defaultTargetUrl] : [],
    includeLanGateway,
    includeRemoteGateway,
  };
}
