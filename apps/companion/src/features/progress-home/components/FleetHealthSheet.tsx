import * as Clipboard from 'expo-clipboard';
import React, { useState } from 'react';
import { Text, View } from 'react-native';

import {
  type FleetNodeHealth,
  fleetNodeLoadLabel,
  fleetNodeStateLabel,
  type FleetWorktreesPruneResult,
  Methods,
  type ProviderAccountsSnapshotResult,
  providerQuotaRows,
  quotaTone,
  quotaWindowTitle,
  type SlotStatus,
  tightestQuotaWindow,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';
import { countSlots, nodeSkew } from '@farmslot/review-dispatch';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { useConnectionStore } from '../../../store/connection';
import { useFleetStore } from '../../../store/fleet';
import { SEVERITY_COLORS, STATUS_COLORS } from '../../fleet-health/fleet-health-colors';
import { useFleetHealth } from '../../fleet-health/use-fleet-health';
import { homeConnection, messageOf } from '../home-connection';
import { homeStyles as styles } from '../styles/progress-home.styles';

import { HomeButton } from './HomeButton';
import { HomeSection } from './HomeSection';

const QUOTAS = resourceQuery<ProviderAccountsSnapshotResult>(Methods.PROVIDER_ACCOUNTS_SNAPSHOT);
const NO_SLOTS: readonly SlotStatus[] = [];

function NodeCard({
  node,
  slots,
  onCopy,
}: {
  node: FleetNodeHealth;
  slots: readonly SlotStatus[];
  onCopy: (node: FleetNodeHealth) => void;
}) {
  const { active, ready, total } = countSlots(slots, node.machine);
  return (
    <View testID={`fleet-sheet-node-${node.machine}`} style={styles.card}>
      <View style={styles.row}>
        <View style={[styles.dot, { backgroundColor: SEVERITY_COLORS[node.severity] }]} />
        <Text style={styles.title}>{node.machine}</Text>
        <Text style={[styles.muted, styles.grow]} numberOfLines={1}>
          {fleetNodeStateLabel(node)}
        </Text>
      </View>
      <Text style={styles.text}>
        {active} active · {ready} ready of {total} slots
      </Text>
      {node.load ? <Text style={styles.muted}>{fleetNodeLoadLabel(node.load)}</Text> : null}
      {nodeSkew(node).map((line) => (
        <Text key={line} style={styles.warn}>
          {line}
        </Text>
      ))}
      {node.build.updateCommand ? (
        <HomeButton
          testID={`fleet-sheet-copy-${node.machine}`}
          label="Copy update command"
          onPress={() => onCopy(node)}
        />
      ) : null}
    </View>
  );
}

function Quotas() {
  const { data, error } = useResourceQuery(QUOTAS);
  const rows = (data ? providerQuotaRows(data, Date.now()) : []).flatMap((row) => {
    const window = tightestQuotaWindow(row.windows);
    return window ? [{ row, window }] : [];
  });
  return (
    <HomeSection title="Model quotas" testID="fleet-sheet-quotas">
      {rows.map(({ row, window }) => (
        <View
          key={`${row.machine}:${row.runner}:${row.profile}`}
          testID={`fleet-sheet-quota-${row.machine}-${row.runner}-${row.profile}`}
          style={styles.row}
        >
          <View
            style={[styles.dot, { backgroundColor: STATUS_COLORS[quotaTone(window.remaining)] }]}
          />
          <View style={styles.grow}>
            <Text style={styles.title}>
              {row.runner} · {row.profile}
            </Text>
            <Text style={styles.muted}>
              {window.remaining}% left {quotaWindowTitle(window)}
              {window.resetIn ? ` · resets in ${window.resetIn}` : ''} · {row.machine}
            </Text>
          </View>
        </View>
      ))}
      {rows.length ? null : (
        <Text style={styles.muted}>
          {error?.message ?? (data ? 'No quota reported yet.' : 'Reading quotas…')}
        </Text>
      )}
    </HomeSection>
  );
}

function Cleanup({ preview }: { preview: FleetWorktreesPruneResult }) {
  const count = preview.removed.length;
  return (
    <View testID="fleet-sheet-cleanup" style={styles.stack}>
      <Text style={styles.text}>
        {count
          ? `${count} finished worktree${count === 1 ? '' : 's'} could go on ${preview.machine}. Nothing was removed.`
          : `No finished worktrees on ${preview.machine}.`}
      </Text>
      {preview.removed.map((entry) => (
        <Text key={entry.path} style={styles.muted}>
          {entry.path} · {entry.reason}
        </Text>
      ))}
    </View>
  );
}

/** Reads and copies only: nothing here changes a node. */
function FleetHealthBody({ onOpenHealth }: { onOpenHealth: () => void }) {
  const { snapshot, connected, refreshing, error, refresh } = useFleetHealth(true);
  const slots = useFleetStore((state) => state.fleet?.slots) ?? NO_SLOTS;
  const admin = useConnectionStore(
    (state) =>
      state.client?.authenticatedPrincipal?.roles.some(
        ({ role, scope }) => role === 'admin' && scope.kind === 'global',
      ) ?? false,
  );
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ notice?: string; error?: string }>({});
  const [cleanup, setCleanup] = useState<FleetWorktreesPruneResult>();
  const act = async (action: () => Promise<string | undefined>) => {
    setBusy(true);
    setResult({});
    try {
      setResult({ notice: await action() });
    } catch (failure) {
      setResult({ error: messageOf(failure) });
    } finally {
      setBusy(false);
    }
  };
  const copy = (node: FleetNodeHealth) =>
    void act(async () => {
      if (!(await Clipboard.setStringAsync(node.build.updateCommand ?? '')))
        throw new Error('The command was not copied.');
      return `Copied the update command for ${node.machine}. Nothing has run.`;
    });
  const preview = () =>
    void act(async () => {
      // Without `apply` the gateway only lists what it would remove.
      setCleanup(
        await homeConnection().client.request<FleetWorktreesPruneResult>(
          Methods.FLEET_WORKTREES_PRUNE,
          {},
        ),
      );
      return undefined;
    });
  const problem = result.error ?? (snapshot ? error : '');
  return (
    <BottomSheetScrollView contentContainerStyle={styles.sheetBody}>
      <HomeSection title="Nodes & slots" testID="fleet-sheet-nodes">
        {snapshot?.nodes.map((node) => (
          <NodeCard key={node.machine} node={node} slots={slots} onCopy={copy} />
        ))}
        {snapshot ? null : (
          <Text style={styles.muted}>
            {error || (connected ? 'Reading fleet health…' : 'Not connected to the gateway.')}
          </Text>
        )}
      </HomeSection>
      <Quotas />
      <HomeSection title="Safe actions" testID="fleet-sheet-actions">
        <HomeButton
          testID="fleet-sheet-check"
          label={refreshing ? 'Checking…' : 'Check nodes again'}
          disabled={!connected || refreshing}
          onPress={() => refresh()}
        />
        {admin ? (
          <HomeButton
            testID="fleet-sheet-preview"
            label="Preview worktree cleanup"
            disabled={!connected || busy}
            onPress={preview}
          />
        ) : null}
        <HomeButton
          testID="fleet-sheet-open"
          label="Open Fleet health"
          tone="quiet"
          onPress={onOpenHealth}
        />
        {cleanup ? <Cleanup preview={cleanup} /> : null}
        {result.notice ? <Text style={styles.notice}>{result.notice}</Text> : null}
        {problem ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {problem}
          </Text>
        ) : null}
      </HomeSection>
    </BottomSheetScrollView>
  );
}

export function FleetHealthSheet({
  visible,
  onClose,
  onOpenHealth,
}: {
  visible: boolean;
  onClose: () => void;
  onOpenHealth: () => void;
}) {
  return (
    <BottomSheet
      visible={visible}
      presentation="modal"
      testID="fleet-sheet"
      accessibilityLabel="Fleet Health"
      onClose={onClose}
      header={
        <BottomSheetHeader title="Fleet Health" onClose={onClose} closeTestID="fleet-sheet-close" />
      }
    >
      <FleetHealthBody onOpenHealth={onOpenHealth} />
    </BottomSheet>
  );
}
