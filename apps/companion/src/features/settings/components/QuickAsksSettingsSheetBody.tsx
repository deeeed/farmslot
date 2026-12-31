import { Ionicons } from '@expo/vector-icons';
import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import {
  listAllQuickAskPresets,
  type ListedQuickAskPreset,
  QUICK_ASK_CONTEXTS,
  QUICK_ASK_MAX_CUSTOM_PRESETS,
  QUICK_ASK_MAX_LABEL_LENGTH,
  QUICK_ASK_MAX_PROMPT_LENGTH,
  type QuickAskContext,
} from '@farmslot/protocol';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { VoiceTextInput } from '../../../components/VoiceTextInput';
import { showConfirm } from '../../../lib/feedback';
import { triggerSelectionHaptic } from '../../../lib/haptics';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { useQuickAsksStore } from '../../../store/quick-asks';
import { hasLocalQuickAskCustomizations } from '../../../store/quick-asks-model';

type FilterId =
  | 'all'
  | 'copilot'
  | 'session'
  | 'terminal'
  | 'runs-fleet'
  | 'decisions-prs'
  | 'drops'
  | 'global';

interface FilterOption {
  readonly id: FilterId;
  readonly label: string;
  readonly contexts: readonly QuickAskContext[] | null;
}

const FILTER_OPTIONS: readonly FilterOption[] = [
  { id: 'all', label: 'All', contexts: null },
  { id: 'copilot', label: 'Co-Pilot', contexts: ['copilot'] },
  { id: 'session', label: 'Sessions', contexts: ['session'] },
  { id: 'terminal', label: 'Terminal', contexts: ['terminal'] },
  { id: 'runs-fleet', label: 'Runs & Fleet', contexts: ['run', 'slot', 'fleet'] },
  { id: 'decisions-prs', label: 'Decisions & PRs', contexts: ['decision', 'pr'] },
  { id: 'drops', label: 'Drops', contexts: ['drops'] },
  { id: 'global', label: 'Global', contexts: ['global'] },
];

const CONTEXT_LABELS: Readonly<Record<QuickAskContext, string>> = {
  copilot: 'Co-Pilot',
  session: 'Sessions',
  terminal: 'Terminal',
  run: 'Run',
  slot: 'Slot',
  decision: 'Decision',
  pr: 'PRs',
  fleet: 'Fleet',
  drops: 'Drops',
  global: 'Global',
};

function toggleContext(
  list: readonly QuickAskContext[],
  context: QuickAskContext,
): QuickAskContext[] {
  return list.includes(context) ? list.filter((item) => item !== context) : [...list, context];
}

function ContextPicker({
  selected,
  onToggle,
  testIdPrefix,
}: {
  selected: readonly QuickAskContext[];
  onToggle: (ctx: QuickAskContext) => void;
  testIdPrefix: string;
}) {
  return (
    <View style={styles.contextGrid}>
      {QUICK_ASK_CONTEXTS.map((ctx) => {
        const active = selected.includes(ctx);
        return (
          <Pressable
            key={ctx}
            testID={`${testIdPrefix}-${ctx}`}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: active }}
            onPress={() => {
              triggerSelectionHaptic();
              onToggle(ctx);
            }}
            style={[styles.contextChip, active && styles.contextChipActive]}
          >
            <Text style={[styles.contextChipText, active && styles.contextChipTextActive]}>
              {CONTEXT_LABELS[ctx]}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function QuickAsksSettingsSheetBody() {
  const config = useQuickAsksStore((s) => s.config);
  const storageError = useQuickAsksStore((s) => s.storageError ?? s.syncError);
  const addCustom = useQuickAsksStore((s) => s.addCustom);
  const updatePreset = useQuickAsksStore((s) => s.updatePreset);
  const toggleBuiltInHidden = useQuickAsksStore((s) => s.toggleBuiltInHidden);
  const restoreBuiltIn = useQuickAsksStore((s) => s.restoreBuiltIn);
  const deleteCustom = useQuickAsksStore((s) => s.deleteCustom);
  const reset = useQuickAsksStore((s) => s.reset);

  const [filter, setFilter] = useState<FilterId>('all');
  const [adding, setAdding] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const [newContexts, setNewContexts] = useState<QuickAskContext[]>(['copilot']);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editPrompt, setEditPrompt] = useState('');
  const [editContexts, setEditContexts] = useState<QuickAskContext[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  const canReset = hasLocalQuickAskCustomizations(config);
  const presets = useMemo(() => {
    const all = listAllQuickAskPresets(config);
    const activeTab = FILTER_OPTIONS.find((item) => item.id === filter);
    if (!activeTab?.contexts) return all;
    const wanted = activeTab.contexts;
    return all.filter((preset) => preset.contexts.some((ctx) => wanted.includes(ctx)));
  }, [config, filter]);

  const handleOpenAdd = () => {
    setEditingId(null);
    setFormError(null);
    setAdding(true);
    setNewLabel('');
    setNewPrompt('');
    const activeTab = FILTER_OPTIONS.find((item) => item.id === filter);
    setNewContexts(activeTab?.contexts?.[0] ? [activeTab.contexts[0]] : ['copilot']);
  };

  const handleSaveNew = () => {
    const label = newLabel.trim();
    const prompt = newPrompt.trim();
    if (!label || !prompt || newContexts.length === 0) {
      setFormError('Enter a label, prompt text, and at least one context.');
      return;
    }
    if (config.customPresets.length >= QUICK_ASK_MAX_CUSTOM_PRESETS) {
      setFormError(
        `Maximum of ${QUICK_ASK_MAX_CUSTOM_PRESETS} custom Quick Asks reached. Delete one before adding another.`,
      );
      return;
    }
    addCustom({ label, prompt, contexts: newContexts });
    setAdding(false);
    setNewLabel('');
    setNewPrompt('');
    setFormError(null);
  };

  const handleStartEdit = (preset: ListedQuickAskPreset) => {
    setAdding(false);
    setFormError(null);
    setEditingId(preset.id);
    setEditLabel(preset.label);
    setEditPrompt(preset.prompt);
    setEditContexts([...preset.contexts]);
  };

  const handleSaveEdit = (preset: ListedQuickAskPreset) => {
    const label = editLabel.trim();
    const prompt = editPrompt.trim();
    if (!label || !prompt || editContexts.length === 0) {
      setFormError('Label, prompt text, and at least one context are required.');
      return;
    }
    updatePreset(preset.id, { label, prompt, contexts: editContexts });
    setEditingId(null);
    setFormError(null);
  };

  const handleDeleteCustom = (preset: ListedQuickAskPreset) => {
    showConfirm(
      `Delete "${preset.label}"?`,
      'This custom Quick Ask will be removed from all your devices.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            deleteCustom(preset.id);
          },
        },
      ],
    );
  };

  const handleReset = () => {
    showConfirm(
      'Reset Quick Asks?',
      'Restore all built-in Quick Asks and remove your custom presets on all your devices.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reset',
          style: 'destructive',
          onPress: () => {
            reset();
            setEditingId(null);
            setAdding(false);
            setFormError(null);
          },
        },
      ],
    );
  };

  return (
    <View style={styles.root}>
      {storageError ? <Text style={styles.errorText}>{storageError}</Text> : null}

      <View style={styles.topActions}>
        <ScalePressable
          testID="companion-quick-asks-add"
          accessibilityRole="button"
          haptic="selection"
          scaleTo={0.97}
          style={styles.addButton}
          onPress={handleOpenAdd}
        >
          <Ionicons name="add-circle-outline" size={16} color={colors.accent} />
          <Text style={styles.addButtonText}>Add custom Quick Ask</Text>
        </ScalePressable>
        <ScalePressable
          testID="companion-quick-asks-reset"
          accessibilityRole="button"
          accessibilityState={{ disabled: !canReset }}
          disabled={!canReset}
          haptic="selection"
          scaleTo={0.97}
          style={[styles.resetButton, !canReset && styles.disabled]}
          onPress={handleReset}
        >
          <Ionicons name="refresh-outline" size={14} color={colors.textSecondary} />
          <Text style={styles.resetButtonText}>Reset</Text>
        </ScalePressable>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filterRow}
      >
        {FILTER_OPTIONS.map((option) => {
          const active = filter === option.id;
          return (
            <Pressable
              key={option.id}
              testID={`companion-quick-asks-filter-${option.id}`}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPress={() => {
                triggerSelectionHaptic();
                setFilter(option.id);
              }}
              style={[styles.filterPill, active && styles.filterPillActive]}
            >
              <Text style={[styles.filterPillText, active && styles.filterPillTextActive]}>
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {adding ? (
        <View testID="companion-quick-asks-add-form" style={styles.formCard}>
          <Text style={styles.formHeading}>New Quick Ask</Text>
          <TextInput
            testID="companion-quick-asks-new-label"
            style={styles.input}
            maxLength={QUICK_ASK_MAX_LABEL_LENGTH}
            value={newLabel}
            onChangeText={(value) => {
              setNewLabel(value);
              setFormError(null);
            }}
            placeholder="Short chip label (e.g. Release check)"
            placeholderTextColor={colors.textMuted}
          />
          <VoiceTextInput
            voiceField="quick-ask:new"
            testID="companion-quick-asks-new-prompt"
            style={[styles.input, styles.textArea]}
            maxLength={QUICK_ASK_MAX_PROMPT_LENGTH}
            value={newPrompt}
            onChangeText={(value) => {
              setNewPrompt(value);
              setFormError(null);
            }}
            placeholder="Prompt sent when tapped…"
            multiline
          />
          <Text style={styles.fieldLabel}>Contexts</Text>
          <ContextPicker
            selected={newContexts}
            onToggle={(ctx) => {
              setNewContexts((current) => toggleContext(current, ctx));
              setFormError(null);
            }}
            testIdPrefix="companion-quick-asks-new-ctx"
          />
          {formError ? <Text style={styles.errorText}>{formError}</Text> : null}
          <View style={styles.formActions}>
            <ScalePressable
              testID="companion-quick-asks-save-new"
              accessibilityRole="button"
              haptic="selection"
              style={styles.primaryButton}
              onPress={handleSaveNew}
            >
              <Text style={styles.primaryButtonText}>Save Quick Ask</Text>
            </ScalePressable>
            <ScalePressable
              accessibilityRole="button"
              haptic="selection"
              style={styles.secondaryButton}
              onPress={() => {
                setAdding(false);
                setFormError(null);
              }}
            >
              <Text style={styles.secondaryButtonText}>Cancel</Text>
            </ScalePressable>
          </View>
        </View>
      ) : null}

      <View style={styles.list}>
        {presets.length === 0 ? (
          <Text style={styles.emptyText}>No Quick Asks configured for this context yet.</Text>
        ) : (
          presets.map((preset) => {
            const isEditing = editingId === preset.id;
            return (
              <View
                key={preset.id}
                testID={`companion-quick-ask-row-${preset.id}`}
                style={[styles.card, preset.hidden && styles.cardHidden]}
              >
                {isEditing ? (
                  <View style={styles.editBlock}>
                    <TextInput
                      testID={`companion-quick-ask-edit-label-${preset.id}`}
                      style={styles.input}
                      maxLength={QUICK_ASK_MAX_LABEL_LENGTH}
                      value={editLabel}
                      onChangeText={(value) => {
                        setEditLabel(value);
                        setFormError(null);
                      }}
                      placeholder="Label"
                      placeholderTextColor={colors.textMuted}
                    />
                    <VoiceTextInput
                      voiceField={`quick-ask:${preset.id}`}
                      testID={`companion-quick-ask-edit-prompt-${preset.id}`}
                      style={[styles.input, styles.textArea]}
                      maxLength={QUICK_ASK_MAX_PROMPT_LENGTH}
                      value={editPrompt}
                      onChangeText={(value) => {
                        setEditPrompt(value);
                        setFormError(null);
                      }}
                      placeholder="Prompt text"
                      multiline
                    />
                    <Text style={styles.fieldLabel}>Contexts</Text>
                    <ContextPicker
                      selected={editContexts}
                      onToggle={(ctx) => {
                        setEditContexts((current) => toggleContext(current, ctx));
                        setFormError(null);
                      }}
                      testIdPrefix={`companion-quick-ask-edit-ctx-${preset.id}`}
                    />
                    {formError ? <Text style={styles.errorText}>{formError}</Text> : null}
                    <View style={styles.formActions}>
                      <ScalePressable
                        testID={`companion-quick-ask-save-${preset.id}`}
                        accessibilityRole="button"
                        haptic="selection"
                        style={styles.primaryButton}
                        onPress={() => handleSaveEdit(preset)}
                      >
                        <Text style={styles.primaryButtonText}>Save</Text>
                      </ScalePressable>
                      <ScalePressable
                        accessibilityRole="button"
                        haptic="selection"
                        style={styles.secondaryButton}
                        onPress={() => {
                          setEditingId(null);
                          setFormError(null);
                        }}
                      >
                        <Text style={styles.secondaryButtonText}>Cancel</Text>
                      </ScalePressable>
                    </View>
                  </View>
                ) : (
                  <>
                    <View style={styles.cardHeader}>
                      <View style={styles.cardTitleGroup}>
                        <Text style={styles.cardTitle}>{preset.label}</Text>
                        <View style={styles.badges}>
                          <Text style={[styles.badge, !preset.builtIn && styles.badgeCustom]}>
                            {preset.builtIn ? 'Built-in' : 'Custom'}
                          </Text>
                          {preset.edited ? (
                            <Text style={[styles.badge, styles.badgeEdited]}>Edited</Text>
                          ) : null}
                          {preset.contexts.map((ctx) => (
                            <Text key={ctx} style={styles.badge}>
                              {CONTEXT_LABELS[ctx]}
                            </Text>
                          ))}
                        </View>
                      </View>
                      {preset.builtIn ? (
                        <Switch
                          testID={`companion-quick-ask-toggle-${preset.id}`}
                          accessibilityLabel={`Show ${preset.label}`}
                          value={!preset.hidden}
                          trackColor={{ false: colors.bgInput, true: colors.accent + '99' }}
                          thumbColor={!preset.hidden ? colors.accent : colors.textSecondary}
                          onValueChange={(visible) => {
                            triggerSelectionHaptic();
                            toggleBuiltInHidden(preset.id, !visible);
                          }}
                        />
                      ) : null}
                    </View>
                    <Text style={styles.promptText}>{preset.prompt}</Text>
                    <View style={styles.cardFooter}>
                      <ScalePressable
                        testID={`companion-quick-ask-edit-${preset.id}`}
                        accessibilityRole="button"
                        haptic="selection"
                        style={styles.smallButton}
                        onPress={() => handleStartEdit(preset)}
                      >
                        <Ionicons name="create-outline" size={13} color={colors.textSecondary} />
                        <Text style={styles.smallButtonText}>Edit</Text>
                      </ScalePressable>
                      {preset.builtIn && preset.edited ? (
                        <ScalePressable
                          testID={`companion-quick-ask-restore-${preset.id}`}
                          accessibilityRole="button"
                          haptic="selection"
                          style={styles.smallButton}
                          onPress={() => restoreBuiltIn(preset.id)}
                        >
                          <Ionicons name="refresh-outline" size={13} color={colors.accent} />
                          <Text style={styles.smallButtonText}>Restore</Text>
                        </ScalePressable>
                      ) : null}
                      {!preset.builtIn ? (
                        <ScalePressable
                          testID={`companion-quick-ask-delete-${preset.id}`}
                          accessibilityRole="button"
                          haptic="light"
                          style={[styles.smallButton, styles.deleteButton]}
                          onPress={() => handleDeleteCustom(preset)}
                        >
                          <Ionicons name="trash-outline" size={13} color={colors.statusFail} />
                          <Text style={[styles.smallButtonText, styles.deleteButtonText]}>
                            Delete
                          </Text>
                        </ScalePressable>
                      ) : null}
                    </View>
                  </>
                )}
              </View>
            );
          })
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: spacing.lg,
  },
  topActions: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  addButton: {
    alignItems: 'center',
    backgroundColor: colors.accent + '1E',
    borderColor: colors.accent + '66',
    borderRadius: radii.md,
    borderWidth: 1,
    flex: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
  },
  addButtonText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  resetButton: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 5,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
  },
  resetButtonText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  disabled: {
    opacity: 0.45,
  },
  filterRow: {
    flexDirection: 'row',
    gap: spacing.xs + 2,
  },
  filterPill: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
  },
  filterPillActive: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent,
  },
  filterPillText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '700',
  },
  filterPillTextActive: {
    color: colors.textPrimary,
  },
  formCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.accent + '66',
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm + 2,
    padding: spacing.lg,
  },
  formHeading: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  fieldLabel: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '600',
  },
  input: {
    backgroundColor: colors.bgBase,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
  },
  textArea: {
    minHeight: 74,
    textAlignVertical: 'top',
  },
  contextGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  contextChip: {
    backgroundColor: colors.bgBase,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 4,
  },
  contextChipActive: {
    backgroundColor: colors.accent + '26',
    borderColor: colors.accent,
  },
  contextChipText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  contextChipTextActive: {
    color: colors.textPrimary,
  },
  formActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  primaryButton: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
  },
  primaryButtonText: {
    color: colors.bgBase,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  secondaryButton: {
    backgroundColor: colors.bgBase,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
  },
  secondaryButtonText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  list: {
    gap: spacing.md,
  },
  card: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  cardHidden: {
    opacity: 0.55,
  },
  editBlock: {
    gap: spacing.sm,
  },
  cardHeader: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  cardTitleGroup: {
    flex: 1,
    gap: 5,
    minWidth: 0,
  },
  cardTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  badges: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 5,
  },
  badge: {
    backgroundColor: colors.bgBase,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    color: colors.textSecondary,
    fontSize: 10,
    fontWeight: '700',
    overflow: 'hidden',
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  badgeCustom: {
    backgroundColor: colors.accent + '1E',
    borderColor: colors.accent + '66',
    color: colors.accent,
  },
  badgeEdited: {
    backgroundColor: colors.statusWarn + '1E',
    borderColor: colors.statusWarn + '66',
    color: colors.statusWarn,
  },
  promptText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 19,
  },
  cardFooter: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingTop: 2,
  },
  smallButton: {
    alignItems: 'center',
    backgroundColor: colors.bgBase,
    borderColor: colors.borderSubtle,
    borderRadius: radii.sm + 2,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 4,
    paddingHorizontal: spacing.md,
    paddingVertical: 5,
  },
  smallButtonText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '700',
  },
  deleteButton: {
    borderColor: colors.statusFail + '55',
  },
  deleteButtonText: {
    color: colors.statusFail,
  },
  emptyText: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
    paddingVertical: spacing.md,
    textAlign: 'center',
  },
  errorText: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '600',
  },
});
