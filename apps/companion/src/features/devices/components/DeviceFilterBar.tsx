import { Ionicons } from '@expo/vector-icons';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { InlineSearchInput } from '../../../components/InlineSearchInput';
import { ScalePressable } from '../../../components/ui/ScalePressable';
import type { CollapsibleSearchBinding } from '../../../components/use-collapsible-header-scroll';
import { colors } from '../../../lib/theme';
import { PLATFORM_LABELS } from '../device-fleet-model';
import {
  DEVICE_KINDS,
  DEVICE_PLATFORMS,
  DEVICE_STATE_FILTERS,
  type DeviceKind,
  type DeviceStateFilter,
} from '../device-list-model';
import { deviceListStyles as styles } from '../styles/device-list-styles';
import type { DeviceListModel } from '../use-device-list';

const STATE_LABELS: Record<DeviceStateFilter, string> = {
  all: 'All',
  running: 'Running',
  busy: 'Busy',
  quarantined: 'Quarantined',
};
const KIND_LABELS: Record<DeviceKind, string> = { physical: 'Physical', simulator: 'Simulators' };

function FilterChip({
  id,
  label,
  count,
  selected,
  alert = false,
  onPress,
}: {
  id: string;
  label: string;
  count?: number;
  selected: boolean;
  alert?: boolean;
  onPress: () => void;
}) {
  const tone = selected ? styles.chipTextSelected : alert ? styles.chipTextAlert : null;
  return (
    <ScalePressable
      testID={`companion-devices-filter-${id}`}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      haptic="selection"
      scaleTo={0.95}
      hitSlop={4}
      style={[styles.chip, alert && styles.chipAlert, selected && styles.chipSelected]}
      onPress={onPress}
    >
      <Text numberOfLines={1} style={[styles.chipText, tone]}>
        {label}
      </Text>
      {count === undefined ? null : <Text style={[styles.chipCount, tone]}>{count}</Text>}
    </ScalePressable>
  );
}

export function DeviceFilterBar({
  model: { filters, list, actions },
  search,
}: {
  model: DeviceListModel;
  search?: CollapsibleSearchBinding;
}) {
  const { filterCount, stateCounts, hosts } = list;
  return (
    <View style={styles.filterBar}>
      <View style={styles.searchRow}>
        <InlineSearchInput
          testID="companion-devices-search"
          value={filters.query}
          onChangeText={actions.setQuery}
          placeholder="Search name, host, platform, slot…"
          style={styles.search}
          search={search}
        />
        {filterCount > 0 ? (
          <Pressable
            testID="companion-devices-clear"
            accessibilityRole="button"
            accessibilityLabel={`Clear ${filterCount} active ${filterCount === 1 ? 'filter' : 'filters'}`}
            hitSlop={8}
            style={styles.clear}
            onPress={actions.clearFilters}
          >
            <Text style={styles.clearText}>{filterCount} · Clear</Text>
            <Ionicons name="close" size={13} color={colors.accent} />
          </Pressable>
        ) : null}
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.chipRow}
      >
        {DEVICE_STATE_FILTERS.map((state) => (
          <FilterChip
            key={state}
            id={state}
            label={STATE_LABELS[state]}
            count={stateCounts[state]}
            selected={filters.state === state}
            alert={state === 'quarantined' && stateCounts.quarantined > 0}
            onPress={() => actions.setState(state)}
          />
        ))}
      </ScrollView>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.chipRow}
      >
        {DEVICE_KINDS.map((kind) => (
          <FilterChip
            key={kind}
            id={kind}
            label={KIND_LABELS[kind]}
            selected={filters.kind === kind}
            onPress={() => actions.toggleKind(kind)}
          />
        ))}
        <View style={styles.chipDivider} />
        {DEVICE_PLATFORMS.map((platform) => (
          <FilterChip
            key={platform}
            id={platform}
            label={PLATFORM_LABELS[platform]}
            selected={filters.platform === platform}
            onPress={() => actions.togglePlatform(platform)}
          />
        ))}
        {hosts.length > 1 ? <View style={styles.chipDivider} /> : null}
        {hosts.length > 1
          ? hosts.map((host) => (
              <FilterChip
                key={host}
                id={`host-${host}`}
                label={host}
                selected={filters.host === host}
                onPress={() => actions.toggleHost(host)}
              />
            ))
          : null}
      </ScrollView>
    </View>
  );
}
