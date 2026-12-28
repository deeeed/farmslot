import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import type { QueueItem } from '@farmslot/protocol';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../components/BottomSheet';
import { colors, fonts, radii, spacing } from '../../lib/theme';
import { ReviewDispatchPicker } from '../review-dispatch/ReviewDispatchPicker';
import { SourceStatusSection } from '../sources/SourceStatusSection';

import { PlanningChoices, PlanningField, PlanningToggle } from './PlanningControls';
import { queueItemFacts, queueItemPlacementLock, queueItemSections } from './queue-item-edit-model';
import { useQueueItemEditor } from './use-queue-item-editor';

type Editor = ReturnType<typeof useQueueItemEditor>;

function Slots({ state, actions }: Editor) {
  const { item, draft, slotIds, disabled } = state;
  const lock = queueItemPlacementLock(item);
  if (lock)
    return (
      <Text style={styles.note} testID="companion-queue-edit-placement-lock">
        {lock}
      </Text>
    );
  return (
    <>
      <View style={styles.group}>
        <Text style={styles.label}>Allowed slots</Text>
        <View style={styles.chips}>
          {slotIds.map((slotId) => {
            const checked = draft.allowedSlots.includes(slotId);
            return (
              <Pressable
                key={slotId}
                testID={`companion-queue-edit-slot-${slotId}`}
                accessibilityRole="checkbox"
                accessibilityState={{ checked, disabled }}
                disabled={disabled}
                style={[styles.chip, checked && styles.chipOn]}
                onPress={() => actions.toggleSlot(slotId)}
              >
                <Text style={[styles.chipText, checked && styles.chipTextOn]}>{slotId}</Text>
              </Pressable>
            );
          })}
        </View>
        {draft.allowedSlots.length ? null : <Text style={styles.note}>Any eligible slot.</Text>}
      </View>
      <PlanningChoices
        label="Pinned slot"
        testID="companion-queue-edit-pin"
        options={[{ value: '', label: 'Not pinned' }, ...slotIds.map((value) => ({ value }))]}
        value={draft.slotId}
        disabled={disabled}
        onChange={(slotId) => actions.change({ slotId })}
      />
    </>
  );
}

function Reviews({ state, actions }: Editor) {
  return (
    <View style={styles.group} testID="companion-queue-edit-reviews">
      <Text style={styles.label}>Publication reviews</Text>
      {state.planProblem ? (
        <>
          <Text style={styles.warn}>
            The queued plan cannot run as it is: {state.planProblem}. Add reviews to replace it, or
            drop it.
          </Text>
          <Pressable
            testID="companion-queue-edit-plan-drop"
            accessibilityRole="button"
            disabled={state.disabled}
            style={styles.button}
            onPress={actions.reviewsChanged}
          >
            <Text style={styles.buttonText}>Drop the plan</Text>
          </Pressable>
        </>
      ) : null}
      <ReviewDispatchPicker
        model={state.picker}
        testID="companion-queue-edit-review"
        disabled={state.disabled}
        onChange={actions.reviewsChanged}
      />
    </View>
  );
}

function Status({ state, actions }: Editor) {
  if (state.lock)
    return (
      <Text style={styles.warn} testID="companion-queue-edit-lock">
        {state.lock}
      </Text>
    );
  if (state.moved)
    return (
      <View style={styles.group}>
        <Text style={styles.warn} accessibilityRole="alert" testID="companion-queue-edit-moved">
          This item changed while you were editing it.
        </Text>
        <Pressable
          testID="companion-queue-edit-reload"
          accessibilityRole="button"
          style={styles.button}
          onPress={actions.reload}
        >
          <Text style={styles.buttonText}>Load current values</Text>
        </Pressable>
      </View>
    );
  return state.problem ? (
    <Text style={styles.error} accessibilityRole="alert" testID="companion-queue-edit-error">
      {state.problem}
    </Text>
  ) : null;
}

function QueueItemForm({ item: opened, onClose }: { item: QueueItem; onClose: () => void }) {
  const editor = useQueueItemEditor(opened, onClose);
  const { state, actions } = editor;
  const { item, draft, disabled } = state;
  const sections = queueItemSections(item);
  return (
    <BottomSheetScrollView
      testID="companion-queue-edit-form"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.form}
    >
      <PlanningField
        label="Label"
        testID="companion-queue-edit-label"
        value={draft.label}
        placeholder={item.ticketOrPr}
        editable={!disabled}
        onChangeText={(label) => actions.change({ label })}
      />
      <PlanningField
        label="Priority (lower runs first)"
        testID="companion-queue-edit-priority"
        value={draft.priority}
        keyboardType="numeric"
        editable={!disabled}
        onChangeText={(priority) => actions.change({ priority })}
      />
      <Slots {...editor} />
      {sections.freshChain ? (
        <View pointerEvents={disabled ? 'none' : 'auto'} style={disabled && styles.disabled}>
          <PlanningToggle
            label="Start a fresh review chain"
            detail="Review without the earlier review."
            value={draft.freshChain}
            onChange={(freshChain) => actions.change({ freshChain })}
          />
        </View>
      ) : null}
      {sections.reviews ? <Reviews {...editor} /> : null}
      {sections.sources ? (
        <View pointerEvents={disabled ? 'none' : 'auto'}>
          <SourceStatusSection
            context={{ actions: [], selections: [...draft.sourceSelections] }}
            onSelectionsChange={(sourceSelections) => actions.change({ sourceSelections })}
            onSelectionStateChange={actions.setSourceRefusal}
          />
        </View>
      ) : null}
      <View style={styles.group} testID="companion-queue-edit-facts">
        <Text style={styles.label}>Fixed when queued</Text>
        {queueItemFacts(item).map((fact) => (
          <Text key={fact} style={styles.fact}>
            {fact}
          </Text>
        ))}
        {item.initialContext ? <Text style={styles.fact}>{item.initialContext}</Text> : null}
        <Text style={styles.note}>
          To change any of these, remove the item and dispatch it again.
          {item.backlogItemId ? ' Its backlog item keeps its own settings.' : ''}
        </Text>
      </View>
      <Status {...editor} />
      <Pressable
        testID="companion-queue-edit-save"
        accessibilityRole="button"
        accessibilityState={{ disabled: !state.canSave }}
        disabled={!state.canSave}
        style={[styles.save, !state.canSave && styles.disabled]}
        onPress={() => void actions.save()}
      >
        {state.busy ? (
          <ActivityIndicator color={colors.bgBase} />
        ) : (
          <Text style={styles.saveText}>Save</Text>
        )}
      </Pressable>
    </BottomSheetScrollView>
  );
}

/** Shows a queued item and edits what the queue can change without queuing it again. */
export function QueueItemSheet({ item, onClose }: { item: QueueItem | null; onClose: () => void }) {
  return (
    <BottomSheet
      visible={item !== null}
      onClose={onClose}
      keyboardAvoiding
      testID="companion-queue-edit-sheet"
      backdropAccessibilityLabel="Close queued item"
      header={
        <BottomSheetHeader
          title={item?.label || item?.ticketOrPr || 'Queued item'}
          subtitle={item ? `${item.project} · ${item.flowType}` : undefined}
          closeLabel="Cancel"
          closeTestID="companion-queue-edit-cancel"
          onClose={onClose}
        />
      }
    >
      {item ? <QueueItemForm key={item.id} item={item} onClose={onClose} /> : null}
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  form: { gap: spacing.lg, padding: spacing.lg },
  group: { gap: spacing.sm },
  label: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  chip: {
    borderColor: colors.bgCardHover,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  chipOn: { backgroundColor: colors.accent + '20', borderColor: colors.accent },
  chipText: { color: colors.textMuted, fontSize: fonts.sizeXs, fontWeight: '700' },
  chipTextOn: { color: colors.accent },
  note: { color: colors.textMuted, fontSize: fonts.sizeSm },
  fact: { color: colors.textSecondary, fontSize: fonts.sizeSm },
  warn: { color: colors.statusWarn, fontSize: fonts.sizeSm },
  error: { color: colors.statusFail, fontSize: fonts.sizeSm },
  button: {
    alignSelf: 'flex-start',
    borderColor: colors.accent,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  buttonText: { color: colors.accent, fontSize: fonts.sizeSm, fontWeight: '700' },
  save: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    justifyContent: 'center',
    minHeight: 48,
  },
  saveText: { color: colors.bgBase, fontSize: fonts.sizeMd, fontWeight: '900' },
  disabled: { opacity: 0.5 },
});
