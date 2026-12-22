import { memo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  type NativeSessionObservableWork,
  type NativeSessionObservableWorkStepStatus,
  nativeSessionObservableWorkView,
} from '@farmslot/protocol';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { colors, fonts, spacing } from '../../../lib/theme';
import { ObservableWorkStrip } from '../../workers/components/ObservableWorkStrip';

const MARK_COLOR: Readonly<Record<NativeSessionObservableWorkStepStatus, string>> = {
  pending: colors.textMuted,
  in_progress: colors.accent,
  done: colors.statusOk,
  skipped: colors.textMuted,
  failed: colors.statusFail,
};

/** An open chat's unit: its strip, which opens the named steps when the unit has them. */
export const ObservableWorkChecklist = memo(function ObservableWorkChecklist({
  work,
}: {
  work: NativeSessionObservableWork;
}) {
  // Keyed: another unit, or the same one without its steps, never inherits an open list.
  return work.steps ? (
    <NamedSteps key={work.id} work={work} />
  ) : (
    <ObservableWorkStrip work={work} />
  );
});

function NamedSteps({ work }: { work: NativeSessionObservableWork }) {
  const [open, setOpen] = useState(false);
  const { steps, counts, stateLabel, accessibleLabel } = nativeSessionObservableWorkView(work);
  return (
    <>
      <Pressable
        testID="companion-observable-work-toggle"
        accessibilityRole="button"
        accessibilityLabel={`Steps of ${accessibleLabel}`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(true)}
      >
        <ObservableWorkStrip work={work} />
      </Pressable>
      {open ? (
        <BottomSheet
          visible
          onClose={() => setOpen(false)}
          testID="companion-observable-work-sheet"
          backdropAccessibilityLabel="Close steps"
          bodyStyle={styles.body}
          header={
            <BottomSheetHeader
              title={work.title}
              subtitle={`${counts} · ${stateLabel}`}
              closeLabel="Close"
              closeTestID="companion-observable-work-close"
              onClose={() => setOpen(false)}
            />
          }
        >
          <BottomSheetScrollView contentContainerStyle={styles.list}>
            {steps?.map(({ id, title, status, mark, statusLabel }) => (
              <View
                key={id}
                testID={`companion-observable-work-step-${id}`}
                accessible
                accessibilityLabel={`${title}: ${statusLabel}`}
                style={styles.row}
              >
                <Text style={[styles.mark, { color: MARK_COLOR[status] }]}>{mark}</Text>
                <Text style={[styles.title, status === 'in_progress' && styles.active]}>
                  {title}
                </Text>
                <Text style={styles.status}>{statusLabel}</Text>
              </View>
            ))}
          </BottomSheetScrollView>
        </BottomSheet>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  body: { paddingHorizontal: spacing.xl, paddingTop: spacing.md },
  list: { gap: spacing.sm, paddingBottom: spacing.md },
  row: { alignItems: 'flex-start', flexDirection: 'row', gap: spacing.sm },
  mark: { fontSize: fonts.sizeSm, textAlign: 'center', width: 16 },
  title: { color: colors.textPrimary, flex: 1, fontSize: fonts.sizeSm },
  active: { fontWeight: '700' },
  status: { color: colors.textSecondary, fontSize: fonts.sizeXs },
});
