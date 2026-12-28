import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import {
  accountDisplayName,
  maskEmailText,
  Methods,
  type ProviderAccountsSnapshotResult,
  type ProviderQuotaRowModel,
  quotaTone,
  quotaWindowTitle,
  resetCreditsLabel,
  type SeatQuotaWindowModel,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';
import { useWorkspaceRenderAccess } from '../../../lib/use-workspace-render-access';
import { settingsStyles } from '../settings.styles';
import { SettingsRowGroup } from '../SettingsRowGroup';
import { subscriptionQuotaView } from '../subscription-quota-model';

// Every fleet machine: the same shared observation `farmslot quota` and Command Center read.
const query = resourceQuery<ProviderAccountsSnapshotResult>(Methods.PROVIDER_ACCOUNTS_SNAPSHOT);
const TICK_MS = 30_000;
const FILL = {
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
  unknown: colors.textMuted,
} as const;

function QuotaWindow({ window }: { window: SeatQuotaWindowModel }) {
  const width = window.remaining ?? 0;
  const title = quotaWindowTitle(window);
  const left = window.remaining === null ? 'n/a' : `${width}%`;
  const reset = window.resetIn ? `resets ${window.resetIn}` : '';
  return (
    <View
      style={styles.window}
      accessible
      accessibilityLabel={`${title}: ${left} left${reset ? `, ${reset}` : ''}`}
    >
      {/* Full title on its own line: pool names are long, and the duration tells windows apart. */}
      <Text style={styles.windowLabel}>{title}</Text>
      <View style={styles.meter}>
        <View style={styles.bar}>
          <View
            style={[
              styles.barFill,
              { width: `${width}%`, backgroundColor: FILL[quotaTone(window.remaining)] },
            ]}
          />
        </View>
        <Text style={styles.percent}>{left}</Text>
        <Text style={styles.reset}>{reset}</Text>
      </View>
    </View>
  );
}

function QuotaRow({
  row,
  now,
  isLast,
}: {
  row: ProviderQuotaRowModel;
  now: number;
  isLast: boolean;
}) {
  const resets = resetCreditsLabel(row.resetCredits, now);
  const state = row.state === 'cooling' ? `cooling ${row.coolingFor ?? ''}`.trim() : row.state;
  return (
    <View
      testID={`settings-quota-${row.machine}-${row.runner}-${row.profile}`}
      style={[styles.row, !isLast && styles.rowBorder]}
    >
      <Text style={styles.rowTitle}>
        {row.machine} · {row.runner} · {row.profile}
        <Text style={styles.muted}> ({state})</Text>
      </Text>
      <Text style={styles.muted}>{accountDisplayName(row.email)}</Text>
      {row.coolingPools.map((pool) => (
        <Text key={pool.group} style={styles.muted}>
          {pool.group} cooling {pool.coolingFor ?? ''}
        </Text>
      ))}
      {row.windows.length ? (
        row.windows.map((window) => (
          <QuotaWindow key={`${window.group ?? ''}:${window.kind}`} window={window} />
        ))
      ) : (
        <Text style={styles.muted}>{maskEmailText(row.error ?? 'Quota not reported')}</Text>
      )}
      {resets ? <Text style={styles.muted}>{resets}</Text> : null}
      {row.sampleAge ? <Text style={styles.muted}>Read {row.sampleAge} ago</Text> : null}
    </View>
  );
}

/** Weekly and 5h subscription windows for every provider seat on every farm host. */
export function SubscriptionQuotaSection() {
  // Kept scope: a cold offline launch still shows the owner's saved snapshot.
  const access = useWorkspaceRenderAccess();
  const snapshot = useResourceQuery(access === 'farm' ? query : undefined);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  if (!snapshot.data) {
    return snapshot.error && snapshot.error.code !== 'AUTH_FORBIDDEN' ? (
      <SettingsRowGroup title="Subscriptions & Weekly Quota">
        <Text style={[settingsStyles.errorText, styles.row]}>{snapshot.error.message}</Text>
      </SettingsRowGroup>
    ) : null;
  }
  const { rows, footer } = subscriptionQuotaView(snapshot.data, now);
  return (
    <SettingsRowGroup
      title="Subscriptions & Weekly Quota"
      footer={snapshot.status === 'stale' ? `Saved snapshot, not live. ${footer}` : footer}
    >
      {rows.length ? (
        rows.map((row, index) => (
          <QuotaRow
            key={`${row.machine}:${row.runner}:${row.profile}`}
            row={row}
            now={now}
            isLast={index === rows.length - 1}
          />
        ))
      ) : (
        <Text style={[styles.muted, styles.row]}>No provider accounts reported.</Text>
      )}
    </SettingsRowGroup>
  );
}

const styles = StyleSheet.create({
  row: {
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.lg,
    gap: spacing.sm,
  },
  rowBorder: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.borderSubtle,
  },
  rowTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '600',
  },
  muted: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
  },
  window: {
    gap: spacing.xs,
  },
  windowLabel: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
  },
  meter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  bar: {
    flex: 1,
    height: 6,
    borderRadius: radii.pill,
    backgroundColor: colors.borderStrong,
    overflow: 'hidden',
  },
  barFill: {
    height: '100%',
  },
  percent: {
    width: 40,
    textAlign: 'right',
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    ...tabularNums,
  },
  reset: {
    width: 92,
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    ...tabularNums,
  },
});
