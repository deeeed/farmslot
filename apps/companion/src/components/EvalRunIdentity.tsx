import { Linking, StyleSheet, Text, View } from 'react-native';

import type { EvalRunIdentityView } from '@farmslot/protocol';

import { toast } from '../lib/feedback';
import { colors, fonts, spacing } from '../lib/theme';

function openSource(url: string): void {
  Linking.openURL(url).catch((cause: unknown) =>
    toast.error(`Could not open the link: ${cause instanceof Error ? cause.message : cause}`),
  );
}

/**
 * The operator-only source of an eval run, under its title. `detail` links the source; on a card
 * the whole card is the press target.
 */
export function EvalRunIdentity({
  view,
  detail = false,
  showId = false,
}: {
  view: EvalRunIdentityView;
  detail?: boolean;
  /** Where nothing else on the surface shows the run's own ticket. */
  showId?: boolean;
}) {
  const { sourceUrl } = view;
  const link = detail && sourceUrl ? () => openSource(sourceUrl) : undefined;
  return (
    <View testID="companion-eval-identity" style={styles.container}>
      <View style={styles.row}>
        {view.blind ? (
          <Text testID="companion-eval-blind" style={[styles.pill, styles.blind]}>
            BLIND
          </Text>
        ) : null}
        {view.arm ? (
          <Text testID="companion-eval-arm" style={styles.pill}>
            {view.arm}
          </Text>
        ) : null}
        <Text
          testID="companion-eval-source"
          accessibilityRole={link ? 'link' : undefined}
          onPress={link}
          style={[styles.text, link ? styles.link : null]}
        >
          {view.caseLabel}
        </Text>
        {view.jiraKey ? (
          <Text testID="companion-eval-jira" style={styles.text}>
            {view.jiraKey}
          </Text>
        ) : null}
        {view.reviewRange ? (
          <Text testID="companion-eval-review-range" style={styles.text}>
            {view.reviewRange}
          </Text>
        ) : null}
        {view.trialLabel ? <Text style={styles.muted}>{view.trialLabel}</Text> : null}
        {showId ? (
          <Text testID="companion-eval-opaque-id" style={styles.muted}>
            {view.opaqueId}
          </Text>
        ) : null}
      </View>
      {view.taskSummary ? (
        <Text testID="companion-eval-task" style={styles.text} numberOfLines={2}>
          {view.taskSummary}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: spacing.xs, marginTop: spacing.xs, minWidth: 0 },
  row: {
    alignItems: 'center',
    columnGap: spacing.md,
    flexDirection: 'row',
    flexWrap: 'wrap',
    rowGap: spacing.xs,
  },
  pill: {
    borderColor: colors.accent,
    borderRadius: 4,
    borderWidth: 1,
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  blind: { backgroundColor: colors.accent, color: colors.bgBase },
  text: { color: colors.textSecondary, flexShrink: 1, fontSize: fonts.sizeSm },
  link: { color: colors.accent },
  muted: { color: colors.textMuted, flexShrink: 1, fontSize: fonts.sizeXs },
});
