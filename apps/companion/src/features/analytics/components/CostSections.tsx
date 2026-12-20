import React, { useMemo } from 'react';
import { Text, View } from 'react-native';

import {
  ANALYTICS_METRIC_LABELS,
  ANALYTICS_METRICS,
  analyticsBillingSplit,
  analyticsCostKpis,
  type AnalyticsCostResult,
  analyticsCoverageNotes,
  type AnalyticsMetric,
  analyticsScopeLabel,
  analyticsTimeline,
  formatUsageMetric,
  formatUsagePct,
  formatUsageTokens,
  formatUsageUsd,
  USAGE_BILLING_LABELS,
  usageBilledText,
  usageCacheHitRate,
} from '@farmslot/protocol';
import { BILLING_COLORS } from '@farmslot/theme';

import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import {
  fitTimeline,
  modelRows,
  projectRows,
  seatRows,
  topRunRows,
  totalsRows,
} from '../analytics-screen-model';
import { analyticsStyles as styles } from '../styles/analytics.styles';
import type { AnalyticsScreenModel } from '../use-analytics-controller';

import { UsageCard } from './UsageRows';

const MAX_BARS = 45;
const METRIC_OPTIONS = ANALYTICS_METRICS.map((value) => ({
  value,
  label: ANALYTICS_METRIC_LABELS[value],
  testID: `analytics-metric-${value}`,
}));

function Kpis({ cost }: { cost: AnalyticsCostResult }) {
  return (
    <View style={styles.kpis}>
      {analyticsCostKpis(cost).map(({ id, label, value, delta, note }) => (
        <View key={id} testID={`analytics-kpi-${id}`} accessible style={styles.kpi}>
          <Text style={styles.kpiLabel}>{label}</Text>
          <Text style={styles.kpiValue}>{value}</Text>
          {delta ? <Text style={styles.kpiDelta}>{delta}</Text> : null}
          <Text style={styles.kpiNote}>{note}</Text>
        </View>
      ))}
    </View>
  );
}

function BillingCard({ cost }: { cost: AnalyticsCostResult }) {
  const rows = analyticsBillingSplit(cost);
  const { totals } = cost;
  return (
    <View testID="analytics-card-billing" style={styles.card}>
      <Text style={styles.cardTitle}>Billing split</Text>
      <View style={styles.shareBar}>
        {rows.map(({ mode, share }) => (
          <View key={mode} style={{ flex: share, backgroundColor: BILLING_COLORS[mode] }} />
        ))}
      </View>
      {rows.length === 0 ? <Text style={styles.muted}>No usage recorded.</Text> : null}
      {rows.map(({ mode, totals: t, share }) => (
        <View key={mode} testID={`analytics-billing-${mode}`} accessible style={styles.legendRow}>
          <View style={[styles.dot, { backgroundColor: BILLING_COLORS[mode] }]} />
          <View style={styles.legendCopy}>
            <Text style={styles.usageTitle}>{USAGE_BILLING_LABELS[mode]}</Text>
            <Text style={styles.muted}>{usageBilledText(mode, t)}</Text>
          </View>
          <View style={styles.legendFigures}>
            <Text style={styles.usageValue}>{formatUsagePct(share)}</Text>
            <Text style={styles.muted}>{formatUsageTokens(t.totalTokens)} tok</Text>
          </View>
        </View>
      ))}
      <Text style={styles.muted}>
        Cache hit rate {formatUsagePct(usageCacheHitRate(totals))} ·{' '}
        {formatUsageTokens(totals.cacheReadTokens)} read ·{' '}
        {formatUsageTokens(totals.cacheWriteTokens)} written · saved{' '}
        {formatUsageUsd(totals.cacheSavingsUsd)}
      </Text>
    </View>
  );
}

function TimelineCard({
  cost,
  metric,
  onMetric,
}: {
  cost: AnalyticsCostResult;
  metric: AnalyticsMetric;
  onMetric: (metric: AnalyticsMetric) => void;
}) {
  const { bars, max } = useMemo(
    () => fitTimeline(analyticsTimeline(cost, metric), MAX_BARS),
    [cost, metric],
  );
  const peak = bars.reduce<(typeof bars)[number] | undefined>(
    (top, bar) => (bar.total > (top?.total ?? 0) ? bar : top),
    undefined,
  );
  const summary = peak
    ? `Peak ${formatUsageMetric(peak.total, metric)} · ${peak.label}`
    : 'Nothing to chart for this metric.';
  return (
    <View testID="analytics-card-timeline" style={styles.card}>
      <Text style={styles.cardTitle}>Timeline</Text>
      <SegmentedControl
        testID="analytics-metric"
        size="sm"
        options={METRIC_OPTIONS}
        value={metric}
        onChange={onMetric}
      />
      <Text testID="analytics-timeline-peak" style={styles.muted}>
        {summary}
      </Text>
      {peak ? (
        <>
          <View
            accessible
            accessibilityRole="image"
            accessibilityLabel={`${ANALYTICS_METRIC_LABELS[metric]} over time by billing mode. ${summary}`}
            style={styles.chart}
          >
            {bars.map((bar) => (
              <View key={bar.t} style={styles.bar}>
                {bar.segments.map(({ mode, value }) => (
                  <View
                    key={mode}
                    style={{
                      height: `${(value / max) * 100}%`,
                      backgroundColor: BILLING_COLORS[mode],
                    }}
                  />
                ))}
              </View>
            ))}
          </View>
          <View style={styles.axis}>
            <Text style={styles.muted}>{bars[0]?.label}</Text>
            <Text style={styles.muted}>{bars.length > 1 ? bars.at(-1)?.label : ''}</Text>
          </View>
        </>
      ) : null}
    </View>
  );
}

export function CostSections({
  cost,
  projects,
  metric,
  actions,
}: {
  cost: AnalyticsCostResult;
  projects: readonly string[];
  metric: AnalyticsMetric;
  actions: Pick<AnalyticsScreenModel['actions'], 'openRun' | 'setMetric' | 'setProjects'>;
}) {
  const rows = useMemo(
    () => ({
      projects: projectRows(cost),
      models: modelRows(cost),
      seats: seatRows(cost),
      roles: totalsRows(cost.byRole),
      flows: totalsRows(cost.byFlow),
      topRuns: topRunRows(cost),
    }),
    [cost],
  );
  const notes = analyticsCoverageNotes(cost);
  return (
    <>
      <View>
        <Text testID="analytics-summary" style={styles.summary}>
          Showing {analyticsScopeLabel(projects)} · {cost.runs} finished runs · {cost.sessions}{' '}
          sessions
        </Text>
        {notes.length ? (
          <Text testID="analytics-coverage" style={styles.warn}>
            {notes.join(' · ')}
          </Text>
        ) : null}
      </View>
      <Kpis cost={cost} />
      <BillingCard cost={cost} />
      <TimelineCard cost={cost} metric={metric} onMetric={actions.setMetric} />
      {projects.length === 1 ? null : (
        <UsageCard
          id="projects"
          title="Projects"
          rows={rows.projects}
          pressFor={(row) => () => actions.setProjects([row.key])}
        />
      )}
      <UsageCard id="models" title="Models" rows={rows.models} />
      <UsageCard
        id="top-runs"
        title="Most expensive runs & sessions"
        rows={rows.topRuns}
        pressFor={({ runId }) => (runId ? () => actions.openRun(runId) : undefined)}
      />
      <UsageCard
        id="seats"
        title="Seats & accounts"
        rows={rows.seats}
        empty="No seat labels recorded in this range."
      />
      <UsageCard id="roles" title="By role" rows={rows.roles} />
      <UsageCard id="flows" title="By flow" rows={rows.flows} />
    </>
  );
}
