import { Stack } from 'expo-router';
import { useCallback } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  RefreshControl,
  SectionList,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { FleetDevice } from '@farmslot/protocol';

import { FallbackHeaderBack } from '../../components/FallbackHeaderBack';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { colors, spacing } from '../../lib/theme';

import { DeviceButton } from './components/DeviceButton';
import { DeviceCard } from './components/DeviceCard';
import { DevicePanel } from './components/DevicePanel';
import { deviceStyles as styles } from './styles/device-styles';
import type { DeviceSection } from './device-fleet-model';
import type { DevicesScreenModel } from './use-devices-controller';

function SectionHeader({ section: { machine, problems, data } }: { section: DeviceSection }) {
  return (
    <View style={styles.section} testID={`device-host-${machine.machine}`}>
      <View style={styles.sectionRow}>
        <Text style={styles.title}>{machine.machine}</Text>
        <Text style={styles.muted}>
          {data.length} {data.length === 1 ? 'device' : 'devices'}
        </Text>
      </View>
      {problems.map((problem) => (
        <Text key={problem} style={styles.problem}>
          {problem}
        </Text>
      ))}
      {data.length === 0 && problems.length === 0 ? (
        <Text style={styles.muted}>No devices on this host.</Text>
      ) : null}
    </View>
  );
}

function DeviceList({ screen: { state, actions } }: { screen: DevicesScreenModel }) {
  const insets = useSafeAreaInsets();
  const { cleaningId } = state;
  const { openDevice, confirmRetryClean } = actions;
  const renderItem = useCallback(
    ({ item }: { item: FleetDevice }) => (
      <DeviceCard
        device={item}
        cleaning={cleaningId === item.id}
        onOpen={openDevice}
        onRetryClean={confirmRetryClean}
      />
    ),
    [cleaningId, openDevice, confirmRetryClean],
  );
  return (
    <SectionList
      testID="companion-devices-list"
      sections={state.sections}
      keyExtractor={({ id }) => id}
      renderItem={renderItem}
      renderSectionHeader={({ section }) => <SectionHeader section={section} />}
      contentContainerStyle={[styles.list, { paddingBottom: insets.bottom + spacing.xxxl }]}
      refreshControl={
        <RefreshControl
          refreshing={state.refreshing}
          onRefresh={actions.refresh}
          tintColor={colors.accent}
        />
      }
      ListEmptyComponent={
        state.observation.status === 'loading' ? (
          <ActivityIndicator color={colors.accent} />
        ) : (
          <Text style={styles.muted}>No hosts in this machine scope.</Text>
        )
      }
    />
  );
}

function DevicesBody({ screen }: { screen: DevicesScreenModel }) {
  const { state, actions } = screen;
  if (!state.canRead || state.refusal)
    return (
      <Text testID="companion-devices-refused" style={[styles.warn, styles.message]}>
        {state.refusal ?? 'Open a farm workspace to see its devices.'}
      </Text>
    );
  if (!state.open) return <DeviceList screen={screen} />;
  if (state.device) return <DevicePanel screen={screen} device={state.device} />;
  return (
    <View style={styles.message}>
      {state.observation.status === 'loading' ? (
        <ActivityIndicator color={colors.accent} />
      ) : (
        <Text style={styles.warn}>{state.focusId} is not in the fleet any more.</Text>
      )}
      <DeviceButton label="All devices" onPress={actions.closeDevice} />
    </View>
  );
}

export default function DevicesScreen({ screen }: { screen: DevicesScreenModel }) {
  const { state } = screen;
  return (
    <KeyboardAvoidingView
      testID="companion-screen-devices"
      style={styles.page}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={90}
    >
      <Stack.Screen
        options={{
          title: 'Devices',
          headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/advanced" />,
        }}
      />
      {state.refusal ? null : (
        <ResourceReadStatus
          observation={state.observation}
          label="devices"
          notice={state.notice}
          onRetry={screen.actions.refresh}
          collapseWhenIdle
        />
      )}
      <DevicesBody screen={screen} />
    </KeyboardAvoidingView>
  );
}
