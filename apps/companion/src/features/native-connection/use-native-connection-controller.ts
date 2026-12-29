import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { hasAuthErrorCode } from '@farmslot/protocol';

import { forgetLastPairing, isPairingRunning } from '../../lib/gateway-pairing-claim';
import { inferGatewayProfileKindFromUrl } from '../../lib/gateway-profile-kind';
import { type GatewayProfile, mobileGatewayProfileUrlError } from '../../lib/gateway-profiles';
import { keepCompanionSignIn, resolveCompanionSignIn } from '../../lib/gateway-sign-in';
import { workspaceHome } from '../../lib/workspace-access';
import { useConnectionStore } from '../../store/connection';
import { useGatewayPairingController } from '../settings/use-gateway-pairing-controller';
import type { ProfileConnectionTestState } from '../settings/use-gateway-profile-controller';

import { canOpenWorkspace, pairedGatewayStep } from './connection-guide-model';

type ConnectionState = ReturnType<typeof useConnectionStore.getState>;

const selectNativeConnection = (s: ConnectionState) => ({
  gatewayUrl: s.gatewayUrl,
  client: s.client,
  initializing: s.initializing,
  profiles: s.profiles,
  activeProfileId: s.activeProfileId,
  status: s.status,
  principalId: s.principalId,
  workspaceAccess: s.workspaceAccess,
  lastProbeError: s.lastProbeError,
  setActiveProfile: s.setActiveProfile,
  retryConnection: s.retryConnection,
  saveProfile: s.saveProfile,
});

// Outside React: the first access a pairing grants remounts the whole tree, this screen included.
let pairedProfileId: string | null = null;

/** Leaves for the workspace once the gateway just paired grants access, whichever comes last. */
function openPairedWorkspace(router: Pick<ReturnType<typeof useRouter>, 'dismissTo'>) {
  if (pairedProfileId === null) return;
  const { activeProfileId, status, workspaceAccess: access } = useConnectionStore.getState();
  const step = pairedGatewayStep(pairedProfileId, { activeProfileId, status, access });
  if (step === 'wait') return;
  pairedProfileId = null;
  if (step === 'open') router.dismissTo(workspaceHome(access));
}

/** False once the screen is gone, when late results must not touch its state. */
function useScreenAlive() {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      // Leaving before the gateway grants access gives the plan up; the remount comes with access.
      if (useConnectionStore.getState().workspaceAccess === 'none') pairedProfileId = null;
    };
  }, []);
  return alive;
}

/** `pairingLink` is a pairing QR payload from a pair link; once the connection store is ready it asks, then pairs. */
export function useNativeConnectionController(options: { pairingLink?: string } = {}) {
  const { pairingLink } = options;
  const connection = useConnectionStore(useShallow(selectNativeConnection));
  const router = useRouter();
  const [name, setName] = useState('My gateway');
  const [url, setUrlState] = useState(connection.gatewayUrl);
  const [secret, setSecretState] = useState('');
  const [username, setUsernameState] = useState('');
  const [usernameShown, setUsernameShown] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [pairingImportMessage, setPairingImportMessage] = useState<string | null>(null);
  const [, setProfileConnectionTests] = useState<Record<string, ProfileConnectionTestState>>({});
  const [, setRecentImportedProfiles] = useState<GatewayProfile[]>([]);
  const [draftTargetUrl, setDraftTargetUrl] = useState(connection.gatewayUrl.trim());
  const alive = useScreenAlive();
  const mutation = useRef(false);
  const pastedLink = useRef(false);
  const lastDraftUrl = useRef(url.trim());
  const trimmedUrl = url.trim();
  const clearSignInDraft = (nextTargetUrl: string) => {
    setDraftTargetUrl(nextTargetUrl);
    setSecretState('');
    setUsernameState('');
    setUsernameShown(false);
  };
  const setUrl = (nextUrl: string) => {
    setUrlState(nextUrl);
    const nextTrimmed = nextUrl.trim();
    if (nextTrimmed !== trimmedUrl) {
      lastDraftUrl.current = nextTrimmed;
      clearSignInDraft(nextTrimmed);
    }
  };
  const setSecret = (nextSecret: string) => {
    setDraftTargetUrl(trimmedUrl);
    setSecretState(nextSecret);
  };
  const setUsername = (nextUsername: string) => {
    setDraftTargetUrl(trimmedUrl);
    setUsernameState(nextUsername);
  };
  const pairing = useGatewayPairingController({
    // The one sign-in field has no mode to restore from an imported profile.
    setAuthMode: () => undefined,
    setPairingImportMessage,
    setProfileConnectionTests,
    setRecentImportedProfiles,
    setUrlInput: setUrl,
    setAdvancedGatewaySetupOpen: setManualOpen,
    onPaired: () => {
      clearSignInDraft(trimmedUrl);
      pairedProfileId = useConnectionStore.getState().activeProfileId;
      openPairedWorkspace(router);
    },
    onPairingLinkCancelled: () => {
      // A pasted link was started here, so cancelling it stays here.
      if (!alive.current || pastedLink.current) return;
      const { status, workspaceAccess } = useConnectionStore.getState();
      if (canOpenWorkspace(status, workspaceAccess)) {
        router.dismissTo(workspaceHome(workspaceAccess));
      } else {
        // Consume the rejected route so a remount does not ask again.
        router.setParams({ payload: '' });
      }
    },
  });
  const pairFromLinkRef = useRef(pairing.pairFromLink);
  pairFromLinkRef.current = pairing.pairFromLink;
  const storeReady = Boolean(connection.client) && !connection.initializing;
  useEffect(() => {
    if (lastDraftUrl.current !== trimmedUrl) {
      lastDraftUrl.current = trimmedUrl;
      clearSignInDraft(trimmedUrl);
    }
  }, [trimmedUrl]);
  useEffect(() => {
    // The prompt names the profiles it replaces, so it waits for the store and any running change.
    if (!pairingLink || !storeReady || busy) return;
    pastedLink.current = false;
    pairFromLinkRef.current(pairingLink);
  }, [pairingLink, storeReady, busy]);
  const act = async (work: () => Promise<unknown>) => {
    if (mutation.current || isPairingRunning()) return;
    mutation.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      if (hasAuthErrorCode(cause, 'PRINCIPAL_REQUIRED') && alive.current) setUsernameShown(true);
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      mutation.current = false;
      if (alive.current) setBusy(false);
    }
  };
  const canOpen = canOpenWorkspace(connection.status, connection.workspaceAccess);
  // Back to the workspace already under this screen, not a second copy of it on the stack: a
  // pushed connection or pair screen replaced by the tabs left the old tabs behind it.
  const openWorkspace = () => router.dismissTo(workspaceHome(connection.workspaceAccess));
  useEffect(() => {
    openPairedWorkspace(router);
  }, [canOpen, connection.activeProfileId, router]);
  return {
    viewModel: {
      name,
      url,
      secret,
      username,
      usernameShown,
      error,
      busy: busy || pairing.pairingInProgress,
      manualOpen,
      pairingImportMessage,
      pairingScannerOpen: pairing.pairingScannerOpen,
      pairingInProgress: pairing.pairingInProgress,
      profiles: connection.profiles,
      activeProfileId: connection.activeProfileId,
      status: connection.status,
      principalId: connection.principalId,
      access: connection.workspaceAccess,
      connectionError: connection.lastProbeError,
      canOpen,
    },
    actions: {
      openWorkspace,
      setName,
      setUrl,
      setSecret,
      setUsername,
      showUsername: () => setUsernameShown(true),
      toggleManual: () => setManualOpen((open) => !open),
      openPairingScanner: pairing.openPairingScanner,
      pairFromPastedLink: (payload: string) => {
        if (mutation.current) return;
        pastedLink.current = true;
        forgetLastPairing(); // Pasting again is a new request, also for a link that failed before.
        pairing.pairFromLink(payload);
      },
      closePairingScanner: pairing.closePairingScanner,
      handlePairingBarcodeScanned: pairing.handlePairingBarcodeScanned,
      selectProfile: (id: string) => act(() => connection.setActiveProfile(id)),
      retry: () => act(() => connection.retryConnection()),
      save: () =>
        act(async () => {
          const targetUrl = url.trim();
          const problem = mobileGatewayProfileUrlError(targetUrl);
          if (problem) throw new Error(problem);
          if (!name.trim()) throw new Error('Enter a profile name.');
          if ((secret.length > 0 || username.length > 0) && draftTargetUrl !== targetUrl) {
            if (alive.current) clearSignInDraft(targetUrl);
            throw new Error('Gateway URL changed. Re-enter credentials for the current URL.');
          }
          const auth = await resolveCompanionSignIn(targetUrl, secret, { username });
          if (alive.current) setSecretState('');
          const profile = {
            id: `native-profile-${Date.now()}`,
            name: name.trim(),
            url: targetUrl,
            kind: inferGatewayProfileKindFromUrl(targetUrl),
            authMode: auth.authMode,
          };
          await keepCompanionSignIn(
            auth,
            ({ onReplace, onCommitted }) =>
              connection.saveProfile(profile, auth.secret, auth.personSession, auth.verification, {
                onReplace,
                onCommitted,
              }),
            { profile },
          );
          if (alive.current) {
            setUsernameState('');
            setUsernameShown(false);
          }
          await connection.setActiveProfile(profile.id);
        }),
    },
  };
}
