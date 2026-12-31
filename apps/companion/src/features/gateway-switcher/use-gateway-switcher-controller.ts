import { useEffect, useRef } from 'react';

import { toast } from '../../lib/feedback';
import type { GatewayProfile } from '../../lib/gateway-profiles';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { summarizeGatewayHeroStatus } from '../settings/settings-summary-model';
import { useGatewayProfileController } from '../settings/use-gateway-profile-controller';
import { useShownGatewayHealth } from '../settings/use-shown-gateway-health';

import { currentGatewayName, isCurrentGateway } from './gateway-switcher-model';

/** The Settings form fields the profile controller fills in; the switcher has no form. */
const NO_FORM = {
  urlInput: '',
  setUrlInput: () => undefined,
  setAuthMode: () => undefined,
  setPairingImportMessage: () => undefined,
  setRecentImportedProfiles: () => undefined,
};

/** Name and connection state of the gateway in use, for the header pill. */
export function useCurrentGateway() {
  const name = useConnectionStore((s) =>
    currentGatewayName(
      s.profiles.find(({ id }) => id === s.activeProfileId),
      s.gatewayUrl,
    ),
  );
  const hasActiveProfile = useConnectionStore((s) =>
    s.profiles.some(({ id }) => id === s.activeProfileId),
  );
  const connectionStatus = useConnectionStore((s) => s.status);
  const signedOut = useConnectionStore((s) => s.signedOut);
  const healthStatus = useShownGatewayHealth();
  const workspaceAccess = useWorkspaceRenderAccess();
  const { label, tone } = summarizeGatewayHeroStatus({
    healthStatus,
    connectionStatus,
    signedOut,
    workspaceAccess,
    hasActiveProfile,
    lastSuccessfulProbeAt: null,
    lastProbeLatencyMs: null,
    lastSyncError: null,
  });
  return { name, label, tone };
}

/** The saved gateways and the one-tap switch, with the checks and reset Settings uses. */
export function useGatewaySwitcherController(visible: boolean, onSwitched: () => void) {
  const profiles = useConnectionStore((s) => s.profiles);
  const activeProfileId = useConnectionStore((s) => s.activeProfileId);
  const signedOut = useConnectionStore((s) => s.signedOut);
  // Closing the sheet drops a switch still being checked: it must not undo a later choice.
  const abandoned = useRef(false);
  useEffect(() => {
    abandoned.current = !visible;
    return () => {
      abandoned.current = true;
    };
  }, [visible]);
  const { activateProfile, connectionTestsInProgress, profileConnectionTests } =
    useGatewayProfileController({
      ...NO_FORM,
      profiles,
      displayedProfiles: profiles,
      activeProfile: profiles.find(({ id }) => id === activeProfileId),
      isAbandoned: () => abandoned.current,
    });

  const select = async (profile: GatewayProfile) => {
    try {
      await activateProfile(profile);
      // A gateway that did not answer leaves the current one in place, and the sheet open.
      if (isCurrentGateway(useConnectionStore.getState(), profile.id)) onSwitched();
    } catch (error) {
      toast.error('Gateway not switched', error instanceof Error ? error.message : String(error));
    }
  };

  return {
    rows: profiles.map((profile) => ({
      profile,
      current: isCurrentGateway({ activeProfileId, signedOut }, profile.id),
      check: profileConnectionTests[profile.id],
    })),
    switching: connectionTestsInProgress,
    select,
  };
}
