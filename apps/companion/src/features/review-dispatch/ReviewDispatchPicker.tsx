import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { REVIEW_MODES } from '@farmslot/protocol';
import {
  type ReviewDispatchAction,
  type ReviewDispatchRow,
  type ReviewDispatchViewModel,
} from '@farmslot/review-dispatch';

import { colors, fonts, radii, spacing } from '../../lib/theme';

import { useReviewDispatchCatalog } from './use-review-dispatch-catalog';

type ReviewRequestPayload = ReturnType<ReviewDispatchViewModel['toRequestPayload']>;

export function ReviewDispatchPicker({
  model,
  disabled = false,
  review = true,
  testID = 'companion-review-dispatch',
  onChange,
  action,
  actionLabel,
  onInvoke,
  renderRowResources,
  discover = true,
  modelOnly = false,
  runnerModelOnly = false,
  triggerLabel,
  open,
  onOpenChange,
}: {
  model: ReviewDispatchViewModel;
  disabled?: boolean;
  review?: boolean;
  testID?: string;
  onChange?: () => void;
  action?: ReviewDispatchAction;
  actionLabel?: string;
  onInvoke?: (action: ReviewDispatchAction, payload: ReviewRequestPayload) => void;
  renderRowResources?: (row: ReviewDispatchRow, index: number) => React.ReactNode;
  discover?: boolean;
  /** The caller fixes the runner: only its model is a choice. */
  modelOnly?: boolean;
  /** The caller names the row itself and has no effort to pass on. */
  runnerModelOnly?: boolean;
  triggerLabel?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const expanded = open ?? ownOpen;
  const changeOpen = (value: boolean) => {
    setOwnOpen(value);
    onOpenChange?.(value);
  };
  const { error, change } = useReviewDispatchCatalog(
    model,
    onChange,
    discover && (!triggerLabel || expanded),
  );
  const [otherModels, setOtherModels] = useState<Record<string, boolean>>({});
  const [modelFilters, setModelFilters] = useState<Record<string, string>>({});
  if (triggerLabel && !expanded)
    return (
      <Choice
        label={triggerLabel}
        testID={`${testID}-open`}
        disabled={disabled}
        onPress={() => changeOpen(true)}
      />
    );
  return (
    <View style={[styles.picker, triggerLabel ? { width: '100%' } : undefined]} testID={testID}>
      {triggerLabel ? (
        <Choice label="Close review setup" disabled={disabled} onPress={() => changeOpen(false)} />
      ) : null}
      {model.canStartFreshChain && (
        <Choice
          label={model.freshChainLabel}
          testID={`${testID}-fresh-chain`}
          selected={model.freshChain}
          disabled={disabled}
          onPress={() => change(() => model.setFreshChain(!model.freshChain))}
        />
      )}
      {model.rows.map((row, index) => {
        const runner = model.catalog.runners.find((entry) => entry.id === row.selection.runner);
        const executionDisabled = disabled || model.executionLocked(row.id);
        const customKey = `${row.id}:${row.selection.runner}`;
        const models = model.modelPickerState(row.id, modelFilters[customKey]);
        const field = { model, row, index, testID, disabled: executionDisabled, change };
        const showOtherModel = Boolean(otherModels[customKey] || models.customModel);
        return (
          <View style={styles.card} key={row.id} testID={`${testID}-row-${index}`}>
            {modelOnly ? null : (
              <>
                {runnerModelOnly ? null : (
                  <RowHeader {...field} disabled={disabled} review={review} />
                )}
                <RunnerField {...field} />
              </>
            )}
            <View style={styles.modelEffort}>
              <View style={styles.field}>
                <Text style={styles.label}>Model</Text>
                {models.searchable && (
                  <TextInput
                    accessibilityLabel="Filter models"
                    style={styles.input}
                    placeholder="Filter models"
                    placeholderTextColor={colors.textMuted}
                    value={modelFilters[customKey] ?? ''}
                    editable={!executionDisabled}
                    onChangeText={(value) =>
                      setModelFilters((current) => ({ ...current, [customKey]: value }))
                    }
                  />
                )}
                <View style={styles.row}>
                  <Choice
                    label={`${modelOnly ? 'Default' : 'Runner default'}: ${runner?.defaultModel ?? 'automatic'}`}
                    testID={`${testID}-model-${index}-default`}
                    selected={row.selection.model === null}
                    disabled={executionDisabled}
                    onPress={() =>
                      change(() => {
                        setOtherModels((current) => ({ ...current, [customKey]: false }));
                        model.setModel(row.id, null);
                      })
                    }
                  />
                  {models.choices.map((choice) => (
                    <Choice
                      key={choice.id}
                      label={choice.label ?? choice.id}
                      testID={`${testID}-model-${index}-${choice.id}`}
                      selected={row.selection.model === choice.id}
                      disabled={executionDisabled}
                      onPress={() =>
                        change(() => {
                          setOtherModels((current) => ({ ...current, [customKey]: false }));
                          model.setModel(row.id, choice.id);
                        })
                      }
                    />
                  ))}
                </View>
                {runner?.allowCustomModels && (
                  <Choice
                    label="Other model"
                    testID={`${testID}-other-model-${index}`}
                    selected={showOtherModel}
                    disabled={executionDisabled}
                    onPress={() =>
                      setOtherModels((current) => ({
                        ...current,
                        [customKey]: !current[customKey],
                      }))
                    }
                  />
                )}
                {runner?.allowCustomModels && showOtherModel && (
                  <TextInput
                    testID={`${testID}-custom-model-${index}`}
                    style={styles.input}
                    value={row.selection.model ?? ''}
                    placeholder="Runner default or model id"
                    placeholderTextColor={colors.textMuted}
                    editable={!executionDisabled}
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChangeText={(value) => change(() => model.setModel(row.id, value || null))}
                  />
                )}
              </View>
              {modelOnly || runnerModelOnly ? null : <EffortField {...field} />}
            </View>
            {renderRowResources?.(row, index)}
            {review && (
              <>
                <Text style={styles.label}>Review mode</Text>
                <View style={styles.row}>
                  {REVIEW_MODES.map((mode) => (
                    <Choice
                      key={mode}
                      label={mode.toUpperCase()}
                      testID={`${testID}-mode-${index}-${mode}`}
                      selected={row.selection.mode === mode}
                      disabled={disabled || model.freshChain}
                      onPress={() => change(() => model.setMode(row.id, mode))}
                    />
                  ))}
                </View>
                {row.selection.mode === 'warm' && (
                  <View style={styles.row} testID={`${testID}-lineage-${index}`}>
                    <Text style={styles.label}>Retained review</Text>
                    {(
                      model.context.reviewLineages ??
                      model.context.reviewContext?.reviewLineages ??
                      []
                    ).map((context) =>
                      context ? (
                        <Choice
                          key={context.reviewId}
                          label={context.reviewId}
                          selected={row.context?.reviewId === context.reviewId}
                          disabled={disabled}
                          onPress={() => change(() => model.setReviewContext(row.id, context))}
                        />
                      ) : null,
                    )}
                  </View>
                )}
                {row.note ? (
                  <Text style={styles.help} testID={`${testID}-note-${index}`}>
                    {row.note}
                  </Text>
                ) : null}
                <Text style={styles.help}>
                  {row.selection.mode === 'warm'
                    ? "Continue this review's session for changes since its last reviewed head. An unavailable session cannot be resumed."
                    : 'Create a fresh reviewer session for the complete PR diff.'}
                </Text>
              </>
            )}
          </View>
        );
      })}
      {model.context.allowSequence && (
        <Choice
          testID={`${testID}-add`}
          label={review ? '+ Add review' : '+ Add model alternative'}
          disabled={disabled || !model.canAddRow}
          onPress={() =>
            change(() => {
              model.addRow();
            })
          }
        />
      )}
      {model.errors.map((message) => (
        <Text key={message} style={styles.error}>
          {message}
        </Text>
      ))}
      {error && <Text style={styles.error}>{error}</Text>}
      {action && onInvoke && (
        <Choice
          testID={`${testID}-submit`}
          label={actionLabel ?? action}
          disabled={disabled || !model.canInvoke(action)}
          onPress={() => change(() => onInvoke(action, model.toRequestPayload()))}
        />
      )}
    </View>
  );
}

interface RowFieldProps {
  model: ReviewDispatchViewModel;
  row: ReviewDispatchRow;
  index: number;
  testID: string;
  disabled: boolean;
  change: (edit: () => void) => void;
}

function RowHeader({
  model,
  row,
  index,
  disabled,
  change,
  review,
}: RowFieldProps & { review: boolean }) {
  return (
    <View style={styles.row}>
      <Text style={styles.title}>
        {review ? 'Review' : 'Execution'} {index + 1}
      </Text>
      {model.context.allowSequence && (
        <>
          <Choice
            label="Move up"
            disabled={disabled || index === 0}
            onPress={() => change(() => model.moveRow(row.id, index - 1))}
          />
          <Choice
            label="Move down"
            disabled={disabled || index === model.rows.length - 1}
            onPress={() => change(() => model.moveRow(row.id, index + 1))}
          />
          <Choice
            label="Remove"
            disabled={disabled || !model.canRemoveRow}
            onPress={() => change(() => model.removeRow(row.id))}
          />
        </>
      )}
    </View>
  );
}

function RunnerField({ model, row, index, testID, disabled, change }: RowFieldProps) {
  return (
    <>
      <Text style={styles.label}>Runner</Text>
      <View style={styles.row}>
        {model.catalog.runners.map((runner) => (
          <Choice
            key={runner.id}
            label={runner.label ?? runner.id}
            testID={`${testID}-runner-${index}-${runner.id}`}
            selected={row.selection.runner === runner.id}
            disabled={disabled}
            onPress={() => change(() => model.setRunner(row.id, runner.id))}
          />
        ))}
      </View>
    </>
  );
}

function EffortField({ model, row, index, testID, disabled, change }: RowFieldProps) {
  const known = model.catalog.runners.some((runner) => runner.id === row.selection.runner);
  return (
    <View style={styles.field}>
      <Text style={styles.label}>Effort</Text>
      <View style={styles.row}>
        {(known ? model.effortChoices(row.id) : []).map((choice) => (
          <Choice
            key={choice.value ?? 'default'}
            label={choice.label}
            testID={`${testID}-effort-${index}-${choice.value ?? 'default'}`}
            selected={row.selection.effort === choice.value}
            disabled={disabled}
            onPress={() => change(() => model.setEffort(row.id, choice.value))}
          />
        ))}
      </View>
    </View>
  );
}

function Choice({
  label,
  selected = false,
  disabled = false,
  onPress,
  testID,
}: {
  label: string;
  selected?: boolean;
  disabled?: boolean;
  onPress: () => void;
  testID?: string;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.choice, selected && styles.selected, disabled && styles.disabled]}
    >
      <Text style={[styles.choiceText, selected && styles.selectedText]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  picker: { gap: spacing.md },
  card: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    gap: spacing.sm,
    padding: spacing.md,
  },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, alignItems: 'center' },
  title: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '800', flex: 1 },
  label: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '800' },
  modelEffort: { flexDirection: 'row', gap: spacing.md },
  field: { flex: 1, gap: spacing.sm },
  choice: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    borderColor: colors.bgCardHover,
    borderWidth: 1,
    borderRadius: radii.md,
    padding: spacing.sm,
  },
  selected: { backgroundColor: colors.accent + '20', borderColor: colors.accent },
  choiceText: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '700' },
  selectedText: { color: colors.accent },
  disabled: { opacity: 0.5 },
  input: {
    borderColor: colors.bgCardHover,
    borderWidth: 1,
    borderRadius: radii.md,
    color: colors.textPrimary,
    minHeight: 44,
    padding: spacing.sm,
  },
  help: { color: colors.textMuted, fontSize: fonts.sizeXs },
  error: { color: colors.statusFail, fontSize: fonts.sizeSm },
});
