import { useMemo, useState } from 'react';

import { useViewState } from '../../components/view-state';

import type { DeviceSection } from './device-fleet-model';
import {
  buildDeviceList,
  DEVICE_KINDS,
  DEVICE_LIST_FIELDS,
  DEVICE_PLATFORMS,
  type DeviceFilters,
  type DeviceStateFilter,
  hostFoldId,
  shutdownFoldId,
} from './device-list-model';

const FIELDS = DEVICE_LIST_FIELDS;

/** Filters and folds live in the route; the search text stays on this screen while it is typed. */
export function useDeviceList(sections: readonly DeviceSection[]) {
  const view = useViewState();
  const [query, setQuery] = useState('');
  const state = view.get(FIELDS.state);
  const host = view.get(FIELDS.host);
  const kinds = view.get(FIELDS.kinds);
  const kind = DEVICE_KINDS.find((value) => kinds.includes(value)) ?? null;
  const platform = DEVICE_PLATFORMS.find((value) => kinds.includes(value)) ?? null;
  const filters = useMemo<DeviceFilters>(
    () => ({ query, state, kind, platform, host }),
    [query, state, kind, platform, host],
  );
  const route = view.snapshot();
  const folds = useMemo(() => FIELDS.folds.read(new URLSearchParams(route)), [route]);
  const list = useMemo(() => buildDeviceList(sections, filters, folds), [sections, filters, folds]);

  const actions = useMemo(() => {
    const setKinds = (next: Pick<DeviceFilters, 'kind' | 'platform'>) =>
      view.set(
        FIELDS.kinds,
        [next.kind, next.platform].filter((value) => value !== null),
        'replace',
      );
    const toggleFold = (id: string) => {
      const { [id]: open, ...others } = view.get(FIELDS.folds);
      view.set(FIELDS.folds, open ? others : { ...others, [id]: true }, 'replace');
    };
    return {
      setQuery,
      setState: (next: DeviceStateFilter) => view.set(FIELDS.state, next, 'replace'),
      toggleKind: (next: NonNullable<DeviceFilters['kind']>) =>
        setKinds({ kind: next === kind ? null : next, platform }),
      togglePlatform: (next: NonNullable<DeviceFilters['platform']>) =>
        setKinds({ kind, platform: next === platform ? null : next }),
      toggleHost: (next: string) => view.set(FIELDS.host, next === host ? '' : next, 'replace'),
      clearFilters: () => {
        setQuery('');
        view.update((values) => {
          values.set(FIELDS.state, 'all');
          values.set(FIELDS.kinds, []);
          values.set(FIELDS.host, '');
        }, 'replace');
      },
      toggleHostFold: (machine: string) => toggleFold(hostFoldId(machine)),
      toggleShutdown: (machine: string) => toggleFold(shutdownFoldId(machine)),
    };
  }, [view, kind, platform, host]);

  return { filters, list, actions };
}

export type DeviceListModel = ReturnType<typeof useDeviceList>;
