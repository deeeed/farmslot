import { useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';

import {
  DEVICE_FOCUS_FIELD,
  DEVICE_MODE_FIELD,
  DEVICE_TIER_FIELD,
  DEVICE_TOOLS_FIELD,
  deviceBinding,
  deviceStreamBlock,
  type FleetDevice,
  focusedDevice,
  Methods,
  type RuntimeCapabilityRetryCleanParams,
  type RuntimeCapabilityRetryCleanResult,
} from '@farmslot/protocol';

import { useViewState } from '../../components/view-state';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { showConfirm } from '../../lib/feedback';
import { getResourceCache } from '../../lib/resource-cache';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { useFilterStore } from '../../store/filters';

import { deviceFleetQuery, deviceRefusal, deviceSections, streamTier } from './device-fleet-model';
import { useDeviceControl } from './use-device-control';
import { useDeviceList } from './use-device-list';
import { useDeviceVideo } from './use-device-video';

const RETRY_CLEAN_TIMEOUT_MS = 180_000;

function useAppActive(): boolean {
  const [active, setActive] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) =>
      setActive(next === 'active'),
    );
    return () => subscription.remove();
  }, []);
  return active;
}

export function useDevicesController() {
  const view = useViewState();
  const access = useWorkspaceRenderAccess();
  const client = useConnectionStore((state) => state.client);
  const connected = useConnectionStore((state) => state.status === 'connected');
  const headers = useConnectionStore((state) => state.activeProfileHttpAuthHeaders);
  const machines = useFilterStore((state) => state.filters.machines);
  const focused = useSafeIsFocused();
  const appActive = useAppActive();
  const observation = useResourceQuery(access === 'farm' ? deviceFleetQuery : undefined);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [cleaningId, setCleaningId] = useState<string | null>(null);

  const fleet = observation.data;
  const sections = useMemo(() => (fleet ? deviceSections(fleet, machines) : []), [fleet, machines]);
  const list = useDeviceList(sections);
  const focusId = view.get(DEVICE_FOCUS_FIELD);
  const open = view.get(DEVICE_MODE_FIELD) === 'focus';
  // A link names its device whatever the filters hide; without one, the first they show.
  const choices = focusId ? (fleet?.devices ?? []) : list.list.matches;
  const device = open ? focusedDevice(choices, focusId) : undefined;
  const target = (device && deviceBinding(device)) ?? undefined;
  const watched = device && deviceStreamBlock(device) === null ? target : undefined;
  const tierChoice = view.get(DEVICE_TIER_FIELD);

  const active = focused && appActive && connected ? client : null;
  const control = useDeviceControl(active, target);
  const video = useDeviceVideo(
    active,
    headers,
    watched,
    streamTier(tierChoice, control.session !== null),
  );

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setNotice(null);
    try {
      await getResourceCache()?.retry(deviceFleetQuery);
    } finally {
      setRefreshing(false);
    }
  };

  const retryClean = async (quarantined: FleetDevice) => {
    const slotId = quarantined.slots[0]?.slotId;
    const physicalId = quarantined.shared?.physicalId;
    if (!client || !slotId || !physicalId) return;
    setCleaningId(quarantined.id);
    setNotice(null);
    try {
      const params: RuntimeCapabilityRetryCleanParams = { slotId, physicalId };
      const result = await client.request<RuntimeCapabilityRetryCleanResult>(
        Methods.RUNTIME_CAPABILITY_RETRY_CLEAN,
        params,
        RETRY_CLEAN_TIMEOUT_MS,
      );
      setNotice(
        result.outcome === 'clean'
          ? `${quarantined.name} is clean and can be borrowed again.`
          : `${quarantined.name} is still quarantined: ${result.reason ?? 'no reason given'}`,
      );
      await getResourceCache()?.retry(deviceFleetQuery);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setCleaningId(null);
    }
  };

  return {
    state: {
      canRead: access === 'farm',
      connected,
      observation,
      refusal: deviceRefusal(observation),
      refreshing,
      notice,
      cleaningId,
      focusId,
      open,
      device,
      target,
      tierChoice,
      toolsOpen: view.get(DEVICE_TOOLS_FIELD) === '1',
    },
    list,
    control,
    video,
    actions: {
      refresh: () => void refresh(),
      openDevice: (id: string) =>
        view.update((values) => {
          values.set(DEVICE_MODE_FIELD, 'focus');
          values.set(DEVICE_FOCUS_FIELD, id);
        }),
      closeDevice: () =>
        view.update((values) => {
          values.set(DEVICE_MODE_FIELD, 'grid');
          values.set(DEVICE_FOCUS_FIELD, '');
        }),
      setTier: (tier: typeof tierChoice) => view.set(DEVICE_TIER_FIELD, tier),
      toggleTools: () =>
        view.set(DEVICE_TOOLS_FIELD, view.get(DEVICE_TOOLS_FIELD) === '1' ? '0' : '1'),
      confirmRetryClean: (quarantined: FleetDevice) =>
        showConfirm(
          `Clean ${quarantined.name}?`,
          'The host runs the device’s isolation steps again, which can remove its apps and data. The device stays quarantined if any check fails.',
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Clean', style: 'destructive', onPress: () => void retryClean(quarantined) },
          ],
        ),
    },
  };
}

export type DevicesScreenModel = ReturnType<typeof useDevicesController>;
