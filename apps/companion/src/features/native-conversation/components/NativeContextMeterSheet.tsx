import { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  formatNativeSessionAnalyticsDisplay,
  formatSessionAnalyticsPillLabel,
  formatSubagentMetricDetail,
  formatSubagentModelLabel,
  type NativeSessionAnalytics,
} from '@farmslot/protocol';
import {
  formatContextBreakdownLine,
  type NativeContextFillMetrics,
} from '@farmslot/protocol/client-cache';

import { BottomSheet, BottomSheetScrollView } from '../../../components/BottomSheet';
import { spacing } from '../../../lib/theme';
import { analyticsStyles } from '../styles/native-analytics.styles';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

interface NativeContextFillPillProps {
  metrics?: NativeContextFillMetrics | null;
  analytics?: NativeSessionAnalytics | null;
  hideCost?: boolean;
  onPress: () => void;
}

/** Compact live context-window & session analytics pill rendered in the conversation header. */
export const NativeContextFillPill = memo(function NativeContextFillPill({
  metrics,
  analytics,
  hideCost,
  onPress,
}: NativeContextFillPillProps) {
  const label = formatSessionAnalyticsPillLabel(metrics, analytics, { includeCost: !hideCost });
  if (!label) return null;
  const tone = metrics?.tone ?? 'ok';
  const summary = [
    metrics ? `Context fill: ${metrics.detailLabel}` : null,
    analytics?.compactSummaryLine,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <Pressable
      testID="companion-native-context-meter-toggle"
      accessibilityRole="button"
      accessibilityLabel={`${summary || label}. Tap for session analytics and context actions.`}
      style={[
        styles.contextMeterPill,
        tone === 'warn' && styles.contextMeterPillWarn,
        tone === 'critical' && styles.contextMeterPillCritical,
      ]}
      onPress={onPress}
    >
      {metrics ? (
        <View style={styles.contextMeterTrack}>
          <View
            style={[
              styles.contextMeterFill,
              tone === 'warn' && styles.contextMeterFillWarn,
              tone === 'critical' && styles.contextMeterFillCritical,
              { width: `${metrics.fillPercent}%` },
            ]}
          />
        </View>
      ) : null}
      <Text
        style={[
          styles.contextMeterPillText,
          tone === 'warn' && styles.contextMeterTextWarn,
          tone === 'critical' && styles.contextMeterTextCritical,
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
});

function SessionAnalyticsSections({ analytics }: { analytics: NativeSessionAnalytics }) {
  const view = formatNativeSessionAnalyticsDisplay(analytics);
  const showCostRow =
    analytics.costSource !== 'unavailable' || analytics.cacheHitRatePercent !== undefined;
  const cacheTone = analytics.cacheEfficiencyTone;

  return (
    <>
      {showCostRow ? (
        <View testID="companion-native-analytics-cost" style={analyticsStyles.section}>
          <View style={analyticsStyles.row}>
            <Text style={analyticsStyles.costValue}>{view.costText}</Text>
            <View style={styles.contextSourceBadge}>
              <Text style={styles.contextSourceBadgeText}>{view.costSourceLabel}</Text>
            </View>
            {analytics.compactCacheLabel ? (
              <View
                testID="companion-native-analytics-cache"
                style={[
                  analyticsStyles.cachePill,
                  cacheTone === 'good' && analyticsStyles.cachePillGood,
                  cacheTone === 'fair' && analyticsStyles.cachePillFair,
                  cacheTone === 'low' && analyticsStyles.cachePillLow,
                ]}
              >
                <Text
                  style={[
                    analyticsStyles.cachePillText,
                    cacheTone === 'good' && analyticsStyles.cacheTextGood,
                    cacheTone === 'fair' && analyticsStyles.cacheTextFair,
                    cacheTone === 'low' && analyticsStyles.cacheTextLow,
                  ]}
                >
                  {analytics.compactCacheLabel}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
      ) : null}
      {view.tokenItems.length > 0 ? (
        <View testID="companion-native-analytics-tokens" style={analyticsStyles.section}>
          <View style={analyticsStyles.tokenGrid}>
            {view.tokenItems.map((item) => (
              <View key={item.label} style={analyticsStyles.tokenChip}>
                <Text style={analyticsStyles.tokenLabel}>{item.label}</Text>
                <Text style={analyticsStyles.tokenValue}>{item.value}</Text>
              </View>
            ))}
          </View>
        </View>
      ) : null}
      {view.compactionText ? (
        <View testID="companion-native-analytics-compactions" style={analyticsStyles.section}>
          <View style={analyticsStyles.row}>
            <Text style={analyticsStyles.sectionLabel}>Compactions</Text>
            <Text style={styles.muted}>{view.compactionText}</Text>
          </View>
        </View>
      ) : null}
      {view.subagentHeading ? (
        <View testID="companion-native-analytics-subagents" style={analyticsStyles.section}>
          <View style={analyticsStyles.row}>
            <Text style={analyticsStyles.sectionLabel}>{view.subagentHeading}</Text>
            {view.subagentUsageNote ? (
              <Text style={styles.muted}>{view.subagentUsageNote}</Text>
            ) : null}
          </View>
          {analytics.subagents.length > 0 ? (
            <View style={analyticsStyles.subagentList}>
              {analytics.subagents.slice(-6).map((child) => {
                const modelLabel = formatSubagentModelLabel(child);
                return (
                  <View key={child.id} style={analyticsStyles.subagentRow}>
                    <View style={analyticsStyles.subagentLabelGroup}>
                      <Text numberOfLines={1} style={analyticsStyles.subagentLabel}>
                        {child.label}
                      </Text>
                      {modelLabel ? (
                        <Text numberOfLines={1} style={analyticsStyles.subagentModel}>
                          {modelLabel}
                        </Text>
                      ) : null}
                    </View>
                    <Text style={analyticsStyles.subagentDetail}>
                      {formatSubagentMetricDetail(child)}
                    </Text>
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}
    </>
  );
}

interface NativeContextMeterSheetProps {
  visible: boolean;
  metrics: NativeContextFillMetrics | null;
  analytics?: NativeSessionAnalytics | null;
  canCompact: boolean;
  compactPending?: boolean;
  onClose: () => void;
  onCompact: () => void;
  onNewSessionHere?: () => void;
}

function ContextMeterSheetHeader({
  title,
  metrics,
  onClose,
}: {
  title: string;
  metrics: NativeContextFillMetrics | null;
  onClose: () => void;
}) {
  return (
    <View style={styles.artifactsSheetHeader}>
      <View style={styles.contextSheetTitleRow}>
        <Text style={styles.heading}>{title}</Text>
        {metrics ? (
          <View style={styles.contextSourceBadge}>
            <Text style={styles.contextSourceBadgeText}>
              {metrics.source === 'reported' ? 'Reported' : 'Estimated'}
            </Text>
          </View>
        ) : null}
      </View>
      <Pressable
        testID="companion-native-context-meter-close"
        accessibilityRole="button"
        style={styles.compactAction}
        onPress={onClose}
      >
        <Text style={styles.compactActionText}>Close</Text>
      </Pressable>
    </View>
  );
}

/** Modal action sheet showing context fill, live session analytics, and one-tap Compact / New session here. */
export const NativeContextMeterSheet = memo(function NativeContextMeterSheet({
  visible,
  metrics,
  analytics,
  canCompact,
  compactPending,
  onClose,
  onCompact,
  onNewSessionHere,
}: NativeContextMeterSheetProps) {
  const hasAnalytics = Boolean(analytics?.hasData);
  if (!metrics && !hasAnalytics) return null;
  const breakdownLine = formatContextBreakdownLine(metrics?.breakdown);
  const advice =
    metrics?.tone === 'critical'
      ? 'Context is nearly full. Summarize handoff or start a fresh session here.'
      : metrics?.tone === 'warn'
        ? 'Context is filling up. Summarize handoff or start a fresh session before long edits.'
        : undefined;
  const compactDisabled = !canCompact || Boolean(compactPending);
  const title =
    metrics && hasAnalytics
      ? 'Context & session analytics'
      : metrics
        ? 'Context window'
        : 'Session analytics';

  return (
    <BottomSheet
      presentation="modal"
      visible={visible}
      onClose={onClose}
      testID="companion-native-context-meter-sheet"
      backdropTestID="companion-native-context-meter-backdrop"
      backdropAccessibilityLabel="Close context sheet"
      sheetStyle={sheetStyles.sheet}
      header={<ContextMeterSheetHeader title={title} metrics={metrics} onClose={onClose} />}
    >
      <BottomSheetScrollView contentContainerStyle={styles.artifactsSheetList}>
        {metrics ? (
          <>
            <View style={styles.contextSheetTrack}>
              <View
                style={[
                  styles.contextMeterFill,
                  metrics.tone === 'warn' && styles.contextMeterFillWarn,
                  metrics.tone === 'critical' && styles.contextMeterFillCritical,
                  { width: `${metrics.fillPercent}%` },
                ]}
              />
            </View>
            <Text testID="companion-native-context-meter-detail" style={styles.contextSheetDetail}>
              {metrics.detailLabel}
            </Text>
            {breakdownLine ? (
              <Text testID="companion-native-context-meter-breakdown" style={styles.muted}>
                {breakdownLine}
              </Text>
            ) : null}
          </>
        ) : null}
        {analytics && hasAnalytics ? <SessionAnalyticsSections analytics={analytics} /> : null}
        {advice ? (
          <Text
            style={[
              styles.contextSheetHint,
              metrics?.tone === 'critical' && styles.contextMeterTextCritical,
            ]}
          >
            {advice}
          </Text>
        ) : null}
        <View style={styles.contextSheetActions}>
          <Pressable
            testID="companion-native-context-compact"
            accessibilityRole="button"
            accessibilityHint="Sends the /compact handoff summary prompt to this conversation"
            accessibilityState={{ disabled: compactDisabled }}
            disabled={compactDisabled}
            style={[styles.button, compactDisabled && styles.disabled]}
            onPress={onCompact}
          >
            <Text style={styles.buttonText}>
              {compactPending ? 'Sending summary…' : 'Compact summary'}
            </Text>
          </Pressable>
          {onNewSessionHere ? (
            <Pressable
              testID="companion-native-context-new-session"
              accessibilityRole="button"
              style={styles.contextSecondaryButton}
              onPress={onNewSessionHere}
            >
              <Text style={styles.contextSecondaryButtonText}>New session here</Text>
            </Pressable>
          ) : null}
        </View>
      </BottomSheetScrollView>
    </BottomSheet>
  );
});

const sheetStyles = StyleSheet.create({
  sheet: { paddingHorizontal: spacing.lg, gap: spacing.md },
});
