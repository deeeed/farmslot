import {
  buildGatewayPairingQrPayload,
  type CredentialListResult,
  type GatewayListenInfo,
  Methods,
  type PairingAuthority,
  type PairingCandidatesResult,
  type PairingCreateResult,
  type PrincipalListResult,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import {
  pairingAuthorityFromSelection,
  pairingCandidatePort,
  pairingCandidateRank,
  pairingTargetNeedsRemoteListen,
  resolveRefreshedPairingSelection,
} from '../app-shell-pairing-model.js';

import {
  type AppShellHost,
  DEFAULT_LAN_PAIRING_PROFILE_NAME,
  DEFAULT_PAIRING_PROFILE_NAME,
} from './types.js';

export function formatPairingListenWarning(listen: GatewayListenInfo | undefined): string {
  if (!listen || listen.remotePairingAllowed) return '';
  return (
    `Gateway is listening on ${listen.host}:${listen.port} only. ` +
    'Phones on your LAN cannot reach the LAN/Tailscale URLs in this QR until you restart with GATEWAY_HOST=0.0.0.0 (yarn farmdev does this for an activated credential store) or run farmslot up.'
  );
}

export function invalidatePairingQr(host: AppShellHost): void {
  host.pairingQrDataUrl = '';
  host.pairingPayload = null;
  host.pairingLinkStatus = '';
  host.pairingExpiresAt = '';
  host.pairingProfileCount = 0;
}

export function openPairingPanel(host: AppShellHost): void {
  host.pairingOpen = true;
  host.pairingAuthorityKind = '';
  host.pairingExistingPrincipalId = '';
  host.pairingError = '';
  host.pairingListenWarning = '';
  host.pairingCandidateStatus = '';
  host.pairingSelectedTargetUrls = [];
  host.pairingIncludeLanGateway = false;
  host.pairingIncludeRemoteGateway = false;
  host.pairingSelectionTouched = false;
  host.pairingLanUrlTouched = false;
  host.pairingQrDataUrl = '';
  host.pairingPayload = null;
  host.pairingLinkStatus = '';
  host.pairingExpiresAt = '';
  void refreshPairingCandidates(host);
  void refreshPairingPrincipals(host);
  void refreshPairingListenWarning(host);
}

export function closePairingPanel(host: AppShellHost): void {
  host.pairingOpen = false;
}

export async function refreshPairingListenWarning(host: AppShellHost): Promise<void> {
  host.pairingListenLoading = true;
  const owner = getResourceWorkspaceKey();
  const connection = gateway.resourceConnectionId;
  try {
    if (gateway.connectionState !== 'connected') throw new Error('Gateway is disconnected.');
    const read = await host.updateQuery.retry();
    if (owner !== getResourceWorkspaceKey() || connection !== gateway.resourceConnectionId) return;
    // Listen metadata is a live gateway fact. An origin-fetch error cannot disable LAN pairing;
    // a transport/read failure still refuses the older retained listen snapshot.
    if (!read.data || (read.error && read.error.code !== read.data.observation?.error?.code)) {
      throw new Error(read.error?.message ?? 'Current gateway listen information is unavailable.');
    }
    host.pairingListenWarning = formatPairingListenWarning(read.data.listen);
  } catch (err) {
    host.pairingListenWarning = `Could not read gateway listen address (${err instanceof Error ? err.message : 'unknown error'}). Retry before generating a LAN pairing QR.`;
  } finally {
    host.pairingListenLoading = false;
  }
}

export async function refreshPairingCandidates(host: AppShellHost): Promise<void> {
  try {
    const port =
      pairingCandidatePort(host.pairingLanGatewayUrl) ?? pairingCandidatePort(gateway.gatewayUrl);
    const result = await gateway.request<PairingCandidatesResult>(Methods.PAIRING_CANDIDATES, {
      ...(port ? { port } : {}),
    });
    host.pairingDetectedTargets = [...result.candidates]
      .sort((a, b) => pairingCandidateRank(a) - pairingCandidateRank(b))
      .map((candidate) => ({
        gatewayUrl: candidate.gatewayUrl,
        kind: candidate.kind,
        profileName: candidate.profileName,
        ...(candidate.viaProxy ? { viaProxy: true } : {}),
        ...(candidate.directTls ? { directTls: true } : {}),
      }));
    const defaultTarget = host.pairingDetectedTargets[0];
    const nextSelection = resolveRefreshedPairingSelection({
      touched: host.pairingSelectionTouched,
      current: {
        selectedTargetUrls: host.pairingSelectedTargetUrls,
        includeLanGateway: host.pairingIncludeLanGateway,
        includeRemoteGateway: host.pairingIncludeRemoteGateway,
      },
      defaultTargetUrl: defaultTarget?.gatewayUrl,
      lanGatewayUrl: host.pairingLanGatewayUrl,
      remoteGatewayUrl: host.pairingRemoteGatewayUrl,
    });
    host.pairingSelectedTargetUrls = nextSelection.selectedTargetUrls;
    host.pairingIncludeLanGateway = nextSelection.includeLanGateway;
    host.pairingIncludeRemoteGateway = nextSelection.includeRemoteGateway;
    const hasTailscale = result.candidates.some((candidate) => candidate.kind === 'tailnet');
    host.pairingCandidateStatus = result.candidates.length
      ? `Detected ${result.candidates.length} gateway URL${result.candidates.length === 1 ? '' : 's'}${hasTailscale ? ', including Tailscale' : ''}. Select only the profiles this device should use.`
      : 'No LAN/Tailscale gateway URLs auto-detected; use the fields below.';
    if (!host.pairingLanGatewayUrl.trim() && !host.pairingLanUrlTouched) {
      host.pairingLanGatewayUrl =
        result.candidates.find((candidate) => candidate.kind === 'lan')?.gatewayUrl ?? '';
    }
  } catch (err) {
    host.pairingDetectedTargets = [];
    const fallbackSelection = resolveRefreshedPairingSelection({
      touched: host.pairingSelectionTouched,
      current: {
        selectedTargetUrls: host.pairingSelectedTargetUrls,
        includeLanGateway: host.pairingIncludeLanGateway,
        includeRemoteGateway: host.pairingIncludeRemoteGateway,
      },
      defaultTargetUrl: undefined,
      lanGatewayUrl: host.pairingLanGatewayUrl,
      remoteGatewayUrl: host.pairingRemoteGatewayUrl,
    });
    host.pairingSelectedTargetUrls = fallbackSelection.selectedTargetUrls;
    host.pairingIncludeLanGateway = fallbackSelection.includeLanGateway;
    host.pairingIncludeRemoteGateway = fallbackSelection.includeRemoteGateway;
    host.pairingCandidateStatus = `Could not auto-detect LAN/Tailscale URLs: ${err instanceof Error ? err.message : 'unknown error'}`;
  }
}

export async function refreshPairingPrincipals(host: AppShellHost): Promise<void> {
  host.pairingPrincipalStatus = 'Loading principals…';
  try {
    const [principalResult, credentialResult] = await Promise.all([
      gateway.request<PrincipalListResult>(Methods.PRINCIPAL_LIST, {}),
      gateway.request<CredentialListResult>(Methods.CREDENTIAL_LIST, {
        includeRevoked: false,
      }),
    ]);
    host.pairingManagedPrincipals = principalResult.principals
      .filter((principal) => principal.subject.type !== 'node')
      .sort((a, b) => {
        const byName = a.subject.displayName.localeCompare(b.subject.displayName);
        return byName || a.id.localeCompare(b.id);
      });
    host.pairingCredentials = credentialResult.credentials;
    host.pairingExistingPrincipals = host.pairingManagedPrincipals.filter(
      (principal) => principal.roles.length > 0,
    );
    if (
      !host.pairingExistingPrincipals.some(
        (principal) => principal.id === host.pairingExistingPrincipalId,
      )
    ) {
      host.pairingExistingPrincipalId = '';
    }
    if (
      host.pairingExistingPrincipals.length === 1 &&
      host.pairingAuthorityKind !== 'new-service-principal' &&
      (!host.pairingAuthorityKind || !host.pairingExistingPrincipalId)
    ) {
      host.pairingAuthorityKind = 'existing-principal';
      host.pairingExistingPrincipalId = host.pairingExistingPrincipals[0]!.id;
    }
    host.pairingPrincipalStatus = host.pairingExistingPrincipals.length
      ? ''
      : 'No operator or admin principals are available.';
  } catch (error) {
    host.pairingExistingPrincipals = [];
    host.pairingManagedPrincipals = [];
    host.pairingCredentials = [];
    host.pairingExistingPrincipalId = '';
    host.pairingPrincipalStatus = `Could not load principals: ${error instanceof Error ? error.message : 'unknown error'}`;
  }
}

export async function revokePairingCredential(
  host: AppShellHost,
  credential: CredentialListResult['credentials'][number],
): Promise<void> {
  if (
    !window.confirm(
      `Revoke ${credential.displayName}? Devices using this credential will disconnect.`,
    )
  ) {
    return;
  }
  host.pairingAccessBusyCredentialId = credential.id;
  host.pairingPrincipalStatus = `Revoking ${credential.displayName}…`;
  try {
    await gateway.request(Methods.CREDENTIAL_REVOKE, { credentialId: credential.id });
    await refreshPairingPrincipals(host);
  } catch (error) {
    await refreshPairingPrincipals(host);
    host.pairingPrincipalStatus = `Could not revoke ${credential.displayName}: ${error instanceof Error ? error.message : 'unknown error'}`;
  } finally {
    host.pairingAccessBusyCredentialId = '';
  }
}

export function setPairingTargetSelected(
  host: AppShellHost,
  gatewayUrl: string,
  selected: boolean,
): void {
  host.pairingSelectionTouched = true;
  host.pairingSelectedTargetUrls = selected
    ? [...new Set([...host.pairingSelectedTargetUrls, gatewayUrl])]
    : host.pairingSelectedTargetUrls.filter((candidate) => candidate !== gatewayUrl);
  invalidatePairingQr(host);
}

function collectPairingTargets(host: AppShellHost) {
  return [
    ...host.pairingDetectedTargets.filter((target) =>
      host.pairingSelectedTargetUrls.includes(target.gatewayUrl),
    ),
    ...(host.pairingIncludeLanGateway
      ? [
          {
            profileName: DEFAULT_LAN_PAIRING_PROFILE_NAME,
            gatewayUrl: host.pairingLanGatewayUrl.trim(),
          },
        ]
      : []),
    ...(host.pairingIncludeRemoteGateway
      ? [
          {
            profileName: host.pairingProfileName.trim() || DEFAULT_PAIRING_PROFILE_NAME,
            gatewayUrl: host.pairingRemoteGatewayUrl.trim(),
          },
        ]
      : []),
  ].filter((target, index, allTargets) => {
    if (!target.gatewayUrl) return false;
    return (
      allTargets.findIndex((candidate) => candidate.gatewayUrl === target.gatewayUrl) === index
    );
  });
}

export async function createCompanionPairing(host: AppShellHost, event?: Event): Promise<void> {
  event?.preventDefault();
  const targets = collectPairingTargets(host);
  if (targets.length === 0) {
    host.pairingError = 'Select a detected profile or enable a custom LAN or remote profile.';
    return;
  }
  const invalidTarget = targets.find(
    (target) => !target.gatewayUrl.startsWith('ws://') && !target.gatewayUrl.startsWith('wss://'),
  );
  if (invalidTarget) {
    host.pairingError = `${invalidTarget.profileName} URL must start with ws:// or wss://`;
    return;
  }
  let authority: PairingAuthority;
  try {
    authority = pairingAuthorityFromSelection(
      host.pairingAuthorityKind,
      host.pairingExistingPrincipalId,
      host.pairingNewServiceName,
      host.pairingNewServiceRole,
    );
  } catch (error) {
    host.pairingError = error instanceof Error ? error.message : 'Invalid pairing authority';
    return;
  }
  await refreshPairingListenWarning(host);
  const needsLocalGatewayReachable = targets.some((target) =>
    pairingTargetNeedsRemoteListen(target),
  );
  if (needsLocalGatewayReachable && host.pairingListenWarning) {
    host.pairingError = host.pairingListenWarning;
    return;
  }

  host.pairingBusy = true;
  host.pairingError = '';
  invalidatePairingQr(host);
  try {
    const primaryTarget = targets[0]!;
    const pairing = await gateway.request<PairingCreateResult>(Methods.PAIRING_CREATE, {
      gatewayUrl: primaryTarget.gatewayUrl,
      profileName: primaryTarget.profileName,
      ttlSeconds: 180,
      authority,
    });
    const payload = buildGatewayPairingQrPayload(pairing, targets);
    const { default: QRCode } = await import('qrcode');
    host.pairingQrDataUrl = await QRCode.toDataURL(JSON.stringify(payload), {
      errorCorrectionLevel: 'M',
      margin: 2,
      scale: 6,
    });
    host.pairingExpiresAt = pairing.expiresAt;
    host.pairingProfileCount = payload.profiles.length;
    host.pairingPayload = payload;
    // Past its expiry the gateway refuses the code, so the QR and its link give way to a note.
    setTimeout(
      () => {
        if (host.pairingPayload === payload) host.pairingPayload = null;
      },
      Math.max(0, Date.parse(pairing.expiresAt) - Date.now()),
    );
  } catch (err) {
    host.pairingError = err instanceof Error ? err.message : 'Failed to create pairing QR';
  } finally {
    host.pairingBusy = false;
  }
}

export async function copyPairingText(
  host: AppShellHost,
  text: string,
  done: string,
): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    host.pairingLinkStatus = done;
  } catch (error) {
    host.pairingLinkStatus = `Copy failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
