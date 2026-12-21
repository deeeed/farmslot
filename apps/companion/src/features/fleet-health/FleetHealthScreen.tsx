import React from 'react';
import { Pressable, RefreshControl, Text, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  filterFleetHealthNodes,
  FLEET_HEALTH_FILTER_FIELD,
  FLEET_HEALTH_FILTERS,
  FLEET_HEALTH_NODES_FIELD,
  FLEET_HEALTH_SEVERITY_LABELS,
  fleetGatewayIssues,
  fleetGatewayLabel,
  type FleetHealthGateway,
  type FleetHealthIncident,
  type FleetHealthSnapshot,
} from '@farmslot/protocol';

import { CollapsibleHeaderBar, CollapsibleLargeTitle } from '../../components/CollapsibleHeader';
import { FallbackHeaderBack } from '../../components/FallbackHeaderBack';
import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { useViewChoice } from '../../components/view-state';
import { colors, floatingCopilotGutter } from '../../lib/theme';

import { fleetHealthStyles as styles } from './fleet-health.styles';
import { SEVERITY_COLORS } from './fleet-health-colors';
import { FactRow, FleetHealthNodeCard } from './FleetHealthNodeCard';
import { useFleetHealth } from './use-fleet-health';

const checkedLabel = (at: string | null) => (at ? new Date(at).toLocaleTimeString() : 'not yet');

function GatewayCard({ gateway }: { gateway: FleetHealthGateway }) {
  const color = SEVERITY_COLORS[gateway.severity];
  return (
    <View testID="fleet-health-gateway" style={[styles.card, { borderLeftColor: color }]}>
      <View style={styles.cardHeader}>
        <View style={styles.titleRow}>
          <Text style={styles.title}>Gateway</Text>
          <Text style={[styles.severity, { color }]}>
            {FLEET_HEALTH_SEVERITY_LABELS[gateway.severity]}
          </Text>
        </View>
        <Text style={styles.muted}>{fleetGatewayLabel(gateway)}</Text>
        <Text style={styles.muted}>
          {gateway.connectedNodes}/{gateway.totalNodes} nodes connected
        </Text>
        {fleetGatewayIssues(gateway).map((check) => (
          <FactRow key={check.id} fact={check} />
        ))}
      </View>
    </View>
  );
}

function Incidents({ incidents }: { incidents: readonly FleetHealthIncident[] }) {
  return (
    <View testID="fleet-health-incidents" style={styles.cardBody}>
      <Text style={styles.title}>Recent incidents</Text>
      {incidents.length === 0 ? (
        <Text style={styles.muted}>None since the gateway started.</Text>
      ) : (
        incidents.map(({ id, at, severity, summary }) => (
          <View key={id} style={styles.fact}>
            <Text style={[styles.reason, { color: SEVERITY_COLORS[severity] }]}>{summary}</Text>
            <Text style={styles.muted}>{new Date(at).toLocaleString()}</Text>
          </View>
        ))
      )}
    </View>
  );
}

function FleetHealthBody({
  snapshot,
  canCheck,
  onRecheck,
}: {
  snapshot: FleetHealthSnapshot;
  canCheck: boolean;
  onRecheck: (machine: string) => void;
}) {
  const [filter, setFilter] = useViewChoice(FLEET_HEALTH_FILTER_FIELD);
  const [open, setOpen] = useViewChoice(FLEET_HEALTH_NODES_FIELD);
  const { gateway, nodes, incidents, errors, checkedAt } = snapshot;
  const shown = filterFleetHealthNodes(nodes, filter);
  return (
    <>
      <Text style={styles.muted}>
        Nodes checked {checkedLabel(checkedAt.fast)} · parity checked{' '}
        {checkedLabel(checkedAt.parity)}
      </Text>
      {errors.map((text) => (
        <Text key={text} style={styles.warning}>
          Check incomplete: {text}
        </Text>
      ))}
      <GatewayCard gateway={gateway} />
      <View style={styles.chips}>
        {FLEET_HEALTH_FILTERS.map(({ id, label }) => (
          <Pressable
            key={id}
            testID={`fleet-health-filter-${id}`}
            accessibilityRole="button"
            accessibilityState={{ selected: filter === id }}
            style={[styles.chip, filter === id && styles.chipActive]}
            onPress={() => setFilter(id)}
          >
            <Text style={[styles.chipText, filter === id && styles.chipTextActive]}>
              {label} {filterFleetHealthNodes(nodes, id).length}
            </Text>
          </Pressable>
        ))}
      </View>
      {shown.length === 0 ? (
        <Text testID="fleet-health-empty" style={styles.muted}>
          {nodes.length > 0 ? 'No node matches this filter.' : 'No node is known yet.'}
        </Text>
      ) : (
        shown.map((node) => (
          <FleetHealthNodeCard
            key={node.machine}
            node={node}
            open={open.includes(node.machine)}
            canCheck={canCheck}
            onToggle={() =>
              setOpen((held) =>
                held.includes(node.machine)
                  ? held.filter((machine) => machine !== node.machine)
                  : [...held, node.machine],
              )
            }
            onRecheck={() => onRecheck(node.machine)}
          />
        ))
      )}
      <Incidents incidents={incidents} />
    </>
  );
}

export function FleetHealthScreen() {
  const insets = useSafeAreaInsets();
  const { snapshot, connected, refreshing, error, refresh } = useFleetHealth(true);
  const canCheck = connected && !refreshing;
  const scroll = useCollapsibleHeaderScroll();
  const recheck = () => {
    if (canCheck) refresh();
  };
  return (
    <View style={styles.page}>
      <CollapsibleHeaderBar
        title="Fleet health"
        scrollY={scroll.scrollY}
        leftSlot={<FallbackHeaderBack fallbackHref="/(tabs)/fleet" />}
      />
      <Animated.ScrollView
        testID="companion-screen-fleet-health"
        style={styles.page}
        onScroll={scroll.scrollHandler}
        scrollEventThrottle={16}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: insets.bottom + floatingCopilotGutter },
        ]}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={recheck} tintColor={colors.accent} />
        }
      >
        <CollapsibleLargeTitle title="Fleet health" scrollY={scroll.scrollY} />
        <Pressable
          testID="fleet-health-recheck"
          accessibilityRole="button"
          disabled={!canCheck}
          style={[styles.button, !canCheck && styles.disabled]}
          onPress={recheck}
        >
          <Text style={styles.buttonText}>{refreshing ? 'Checking…' : 'Recheck now'}</Text>
        </Pressable>
        {!connected || error ? (
          <View testID="fleet-health-error" accessibilityRole="alert" style={styles.banner}>
            <Text style={styles.error}>
              {connected ? error : 'Not connected to the gateway. This is the last known state.'}
            </Text>
          </View>
        ) : null}
        {snapshot ? (
          <FleetHealthBody
            snapshot={snapshot}
            canCheck={canCheck}
            onRecheck={(machine) => refresh({ tier: 'parity', machine })}
          />
        ) : connected && !error ? (
          <Text style={styles.muted}>Reading fleet health…</Text>
        ) : null}
      </Animated.ScrollView>
    </View>
  );
}
