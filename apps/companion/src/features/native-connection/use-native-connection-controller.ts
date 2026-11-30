import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';

import { hasAuthErrorCode } from '@farmslot/protocol';

import { inferGatewayProfileKindFromUrl } from '../../lib/gateway-profile-kind';
import { type GatewayProfile, mobileGatewayProfileUrlError } from '../../lib/gateway-profiles';
import { keepCompanionSignIn, resolveCompanionSignIn } from '../../lib/gateway-sign-in';
import { workspaceHome } from '../../lib/workspace-access';
import { useConnectionStore } from '../../store/connection';
import { useGatewayPairingController } from '../settings/use-gateway-pairing-controller';
import type { ProfileConnectionTestState } from '../settings/use-gateway-profile-controller';

/** `pairingLink` is a pairing QR payload from a pair link; once the connection store is ready it asks, then pairs. */
export function useNativeConnectionController(options: { pairingLink?: string } = {}) {
  const { pairingLink } = options;
  const connection = useConnectionStore();
  const router = useRouter();
  const [name, setName] = useState('My gateway');
  const [url, setUrl] = useState(connection.gatewayUrl);
  const [secret, setSecret] = useState('');
  const [username, setUsername] = useState('');
  const [usernameShown, setUsernameShown] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [paired, setPaired] = useState(false);
  const [pairingImportMessage, setPairingImportMessage] = useState<string | null>(null);
  const [, setProfileConnectionTests] = useState<Record<string, ProfileConnectionTestState>>({});
  const [, setRecentImportedProfiles] = useState<GatewayProfile[]>([]);
  const alive = useRef(true);
  const mutation = useRef(false);
  const autoOpenedScanner = useRef(false);
  const openScannerRef = useRef<() => Promise<void>>(async () => undefined);
  const pairing = useGatewayPairingController({
    // The one sign-in field has no mode to restore from an imported profile.
    setAuthMode: () => undefined,
    setPairingImportMessage,
    setProfileConnectionTests,
    setRecentImportedProfiles,
    setUrlInput: setUrl,
    setAdvancedGatewaySetupOpen: setManualOpen,
    onPaired: () => setPaired(true),
    onPairingLinkCancelled: () => {
      if (!alive.current) return;
      const { status, workspaceAccess } = useConnectionStore.getState();
      if (status === 'connected' && workspaceAccess !== 'none') {
        router.dismissTo(workspaceHome(workspaceAccess));
      } else {
        // Consume the rejected route without treating it as a request to open the camera.
        autoOpenedScanner.current = true;
        router.setParams({ payload: '' });
      }
    },
  });
  openScannerRef.current = pairing.openPairingScanner;
  const pairFromLinkRef = useRef(pairing.pairFromLink);
  pairFromLinkRef.current = pairing.pairFromLink;
  const storeReady = Boolean(connection.client) && !connection.initializing;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (pairingLink || autoOpenedScanner.current || connection.profiles.length > 0) return;
    autoOpenedScanner.current = true;
    void openScannerRef.current();
  }, [connection.profiles.length, pairingLink]);
  useEffect(() => {
    // The prompt names the saved profiles a pairing replaces, so it waits for the store to load them.
    if (pairingLink && storeReady) pairFromLinkRef.current(pairingLink);
  }, [pairingLink, storeReady]);
  const act = async (work: () => Promise<unknown>) => {
    if (mutation.current) return;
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
  const canOpen = connection.status === 'connected' && connection.workspaceAccess !== 'none';
  const home = workspaceHome(connection.workspaceAccess);
  // Back to the workspace already under this screen, not a second copy of it on the stack: a
  // pushed connection or pair screen replaced by the tabs left the old tabs behind it.
  const openWorkspace = () => router.dismissTo(home);
  useEffect(() => {
    if (paired && canOpen) router.dismissTo(home);
  }, [paired, canOpen, home, router]);
  return {
    viewModel: {
      name,
      url,
      secret,
      username,
      usernameShown,
      error,
      busy,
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
      closePairingScanner: pairing.closePairingScanner,
      handlePairingBarcodeScanned: pairing.handlePairingBarcodeScanned,
      selectProfile: (id: string) => act(() => connection.setActiveProfile(id)),
      retry: () => act(() => connection.retryConnection()),
      save: () =>
        act(async () => {
          const problem = mobileGatewayProfileUrlError(url.trim());
          if (problem) throw new Error(problem);
          if (!name.trim()) throw new Error('Enter a profile name.');
          const auth = await resolveCompanionSignIn(url.trim(), secret, { username });
          if (alive.current) setSecret('');
          const profile = {
            id: `native-profile-${Date.now()}`,
            name: name.trim(),
            url: url.trim(),
            kind: inferGatewayProfileKindFromUrl(url.trim()),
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
            setUsername('');
            setUsernameShown(false);
          }
          await connection.setActiveProfile(profile.id);
        }),
    },
  };
}
