import { lazy, memo, Suspense, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  type NativeSessionAnalytics,
  type NativeSessionInfo,
  type NativeSessionObservableWork,
  nativeSessionObservableWorkView,
  WORK_PANEL_FIELD,
  type WorkPanelTab,
} from '@farmslot/protocol';
import { workHeaderChip } from '@farmslot/protocol/native-session-models';

import { useViewChoice } from '../../../components/view-state';
import { colors, radii, spacing } from '../../../lib/theme';
import { ObservableWorkStrip } from '../../workers/components/ObservableWorkStrip';

// The sheet pulls in the resource cache; load it on first open only.
const NativeWorkInspectorSheet = lazy(() =>
  import('./NativeWorkInspectorSheet').then((module) => ({
    default: module.NativeWorkInspectorSheet,
  })),
);

export interface NativeWorkInspectorButtonProps {
  session: NativeSessionInfo;
  work: NativeSessionObservableWork;
  analytics?: NativeSessionAnalytics | null;
  activeToolName?: string;
  /** Opens the roll over sheet. Absent where the session cannot be rolled over from. */
  onRollOver?: () => void;
}

/**
 * An open chat's unit: the active step under the header, or a small chip once the chat has moved on
 * from a finished unit. Either opens the Work Inspector.
 */
export const NativeWorkInspectorButton = memo(function NativeWorkInspectorButton(
  props: NativeWorkInspectorButtonProps,
) {
  const { work, session } = props;
  // Shared `workPanel` view state, so reload, Back and shared links restore the sheet and its tab.
  const [panel, setPanel] = useViewChoice(WORK_PANEL_FIELD);
  const open = panel !== 'closed';
  const [lastTab, setLastTab] = useState<WorkPanelTab>();
  if (panel !== 'closed' && panel !== lastTab) setLastTab(panel);
  const { accessibleLabel } = nativeSessionObservableWorkView(work);
  const chip = workHeaderChip(work, session);
  return (
    <>
      <Pressable
        testID="companion-work-inspector-toggle"
        accessibilityRole="button"
        accessibilityLabel={`Work Inspector: ${accessibleLabel}`}
        accessibilityState={{ expanded: open }}
        style={chip ? styles.chip : styles.pill}
        hitSlop={chip ? spacing.sm : undefined}
        onPress={() => setPanel(lastTab ?? 'steps')}
      >
        {chip ? (
          <Text
            testID="companion-work-chip"
            style={[styles.chipText, chip.tone === 'fail' && styles.chipFailed]}
          >
            {chip.label}
          </Text>
        ) : (
          <>
            <View style={styles.strip}>
              <ObservableWorkStrip work={work} />
            </View>
            <Text style={styles.chevron}>›</Text>
          </>
        )}
      </Pressable>
      {lastTab ? (
        // Stays once opened: Replace session opens its own sheet only after this one has left.
        <Suspense fallback={null}>
          <NativeWorkInspectorSheet
            {...props}
            visible={open}
            tab={lastTab}
            onTab={setPanel}
            onClose={() => setPanel('closed')}
          />
        </Suspense>
      ) : null}
    </>
  );
});

const styles = StyleSheet.create({
  pill: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 36,
    paddingBottom: spacing.xs,
    paddingHorizontal: spacing.md,
  },
  chip: {
    alignSelf: 'flex-start',
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  chipText: { color: colors.textSecondary, fontSize: 11 },
  chipFailed: { color: colors.statusFail },
  strip: { flex: 1, minWidth: 0 },
  chevron: { color: colors.accentHover, fontSize: 18 },
});
