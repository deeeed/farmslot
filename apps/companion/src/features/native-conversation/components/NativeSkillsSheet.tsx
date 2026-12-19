import { memo, useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  type NativeSessionSkillDescriptor,
  type NativeSkillSource,
  skillSourceLabel,
} from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

import {
  buildCompanionSkillsSheetModel,
  dispatchCompanionSkillRun,
  toggleSkillChoice,
} from './native-skills-sheet-model';

export interface NativeSkillsSheetProps {
  visible: boolean;
  skills: readonly NativeSessionSkillDescriptor[];
  onClose: () => void;
  onInsert: (names: readonly string[]) => void;
  onLoadForSession: (names: readonly string[]) => void;
  onRun?: (name: string, args?: string) => void;
}

function SourceFilterBar({
  sources,
  activeSource,
  onSelect,
}: {
  sources: readonly NativeSkillSource[];
  activeSource: NativeSkillSource | 'all';
  onSelect: (source: NativeSkillSource | 'all') => void;
}) {
  if (sources.length <= 1) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={sheetStyles.sourceRow}
    >
      {(['all', ...sources] as const).map((source) => {
        const active = activeSource === source;
        return (
          <Pressable
            key={source}
            testID={`companion-native-skills-source-${source}`}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            style={[sheetStyles.sourceChip, active && sheetStyles.sourceChipActive]}
            onPress={() => onSelect(source)}
          >
            <Text style={[sheetStyles.sourceChipText, active && sheetStyles.sourceChipTextActive]}>
              {source === 'all' ? 'All' : skillSourceLabel(source)}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

function NativeSkillRow({
  skill,
  selected,
  argsOpen,
  argsValue,
  onToggleSelect,
  onToggleArgs,
  onChangeArgs,
  onRun,
}: {
  skill: NativeSessionSkillDescriptor;
  selected: boolean;
  argsOpen: boolean;
  argsValue: string;
  onToggleSelect: () => void;
  onToggleArgs: () => void;
  onChangeArgs: (value: string) => void;
  onRun: () => void;
}) {
  return (
    <View
      testID={`companion-native-skill-row-${skill.name}`}
      style={[sheetStyles.row, selected && sheetStyles.rowSelected]}
    >
      <View style={sheetStyles.rowTop}>
        <Pressable
          testID={`companion-native-skill-${skill.name}`}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: selected }}
          style={sheetStyles.identity}
          onPress={onToggleSelect}
        >
          <View style={[sheetStyles.checkbox, selected && sheetStyles.checkboxChecked]}>
            {selected ? <Text style={sheetStyles.checkboxMark}>x</Text> : null}
          </View>
          <Text style={styles.slashPillCommand} numberOfLines={1}>
            /{skill.name}
          </Text>
          <View style={sheetStyles.badge}>
            <Text style={sheetStyles.badgeText}>{skillSourceLabel(skill.source)}</Text>
          </View>
        </Pressable>
        <View style={sheetStyles.rowActions}>
          <Pressable
            testID={`companion-native-skill-args-toggle-${skill.name}`}
            accessibilityRole="button"
            style={sheetStyles.actionBtn}
            onPress={onToggleArgs}
          >
            <Text style={sheetStyles.actionBtnText}>{argsOpen ? 'Hide' : 'Args'}</Text>
          </Pressable>
          <Pressable
            testID={`companion-native-skill-run-${skill.name}`}
            accessibilityRole="button"
            style={[sheetStyles.actionBtn, sheetStyles.runBtn]}
            onPress={onRun}
          >
            <Text style={sheetStyles.runBtnText}>Run</Text>
          </Pressable>
        </View>
      </View>
      <Text
        testID={`companion-native-skill-desc-${skill.name}`}
        numberOfLines={3}
        style={sheetStyles.description}
      >
        {skill.description ?? 'No description provided.'}
      </Text>
      {argsOpen ? (
        <TextInput
          testID={`companion-native-skill-args-${skill.name}`}
          accessibilityLabel={`Arguments for ${skill.name}`}
          placeholder={skill.argumentHint ?? 'Optional arguments...'}
          placeholderTextColor={colors.textMuted}
          value={argsValue}
          onChangeText={onChangeArgs}
          onSubmitEditing={onRun}
          returnKeyType="go"
          autoCapitalize="none"
          autoCorrect={false}
          style={sheetStyles.argsInput}
        />
      ) : null}
    </View>
  );
}

function SkillsSheetFooter({
  disabled,
  onInsert,
  onLoadForSession,
}: {
  disabled: boolean;
  onInsert: () => void;
  onLoadForSession: () => void;
}) {
  return (
    <View style={styles.headerControlsRow}>
      <Pressable
        testID="companion-native-skills-insert"
        accessibilityRole="button"
        disabled={disabled}
        style={[styles.compactAction, disabled && styles.disabled]}
        onPress={onInsert}
      >
        <Text style={styles.compactActionText}>Use this turn</Text>
      </Pressable>
      <Pressable
        testID="companion-native-skills-session"
        accessibilityRole="button"
        disabled={disabled}
        style={[styles.compactAction, disabled && styles.disabled]}
        onPress={onLoadForSession}
      >
        <Text style={styles.compactActionText}>Keep for session</Text>
      </Pressable>
    </View>
  );
}

/**
 * Dedicated searchable Skills browser sheet for Companion chat: filters across skill names and
 * descriptions, displays source scope badges, and offers per-row Run alongside multi-select Load.
 */
export const NativeSkillsSheet = memo(function NativeSkillsSheet({
  visible,
  skills,
  onClose,
  onInsert,
  onLoadForSession,
  onRun,
}: NativeSkillsSheetProps) {
  const [query, setQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<NativeSkillSource | 'all'>('all');
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [expandedArgsFor, setExpandedArgsFor] = useState<string | null>(null);
  const [argsBySkill, setArgsBySkill] = useState<ReadonlyMap<string, string>>(() => new Map());

  const model = useMemo(
    () => buildCompanionSkillsSheetModel(skills, query, sourceFilter),
    [skills, query, sourceFilter],
  );

  if (!visible) return null;

  const resetAndClose = () => {
    setQuery('');
    setSourceFilter('all');
    setChosen([]);
    setExpandedArgsFor(null);
    setArgsBySkill(new Map());
    onClose();
  };

  const applyLoad = (action: (names: readonly string[]) => void) => {
    if (!chosen.length) return;
    action(chosen);
    resetAndClose();
  };

  const runRow = (name: string) => {
    dispatchCompanionSkillRun(name, argsBySkill.get(name), { onRun, onInsert });
    resetAndClose();
  };

  return (
    <Modal transparent visible animationType="fade" onRequestClose={resetAndClose}>
      <View style={styles.historyShade}>
        <View
          testID="companion-native-skills-sheet"
          style={[styles.artifactsSheet, sheetStyles.sheet]}
        >
          <View style={styles.artifactsSheetHeader}>
            <Text style={styles.heading}>
              Skills ({chosen.length ? `${chosen.length} chosen` : model.countLabel})
            </Text>
            <Pressable
              testID="companion-native-skills-close"
              accessibilityRole="button"
              style={styles.compactAction}
              onPress={resetAndClose}
            >
              <Text style={styles.compactActionText}>Close</Text>
            </Pressable>
          </View>
          <TextInput
            testID="companion-native-skills-search"
            accessibilityLabel="Search skills by name or description"
            placeholder="Search skills by name or description..."
            placeholderTextColor={colors.textMuted}
            value={query}
            onChangeText={setQuery}
            autoCapitalize="none"
            autoCorrect={false}
            style={sheetStyles.searchInput}
          />
          <SourceFilterBar
            sources={model.sources}
            activeSource={model.activeSource}
            onSelect={setSourceFilter}
          />
          <ScrollView contentContainerStyle={sheetStyles.list} keyboardShouldPersistTaps="handled">
            {model.visible.map((skill) => (
              <NativeSkillRow
                key={skill.name}
                skill={skill}
                selected={chosen.includes(skill.name)}
                argsOpen={expandedArgsFor === skill.name}
                argsValue={argsBySkill.get(skill.name) ?? ''}
                onToggleSelect={() => setChosen((cur) => toggleSkillChoice(cur, skill.name))}
                onToggleArgs={() =>
                  setExpandedArgsFor((cur) => (cur === skill.name ? null : skill.name))
                }
                onChangeArgs={(value) =>
                  setArgsBySkill((cur) => {
                    const next = new Map(cur);
                    next.set(skill.name, value);
                    return next;
                  })
                }
                onRun={() => runRow(skill.name)}
              />
            ))}
            {!model.visible.length ? <Text style={styles.muted}>No matching skills.</Text> : null}
          </ScrollView>
          <SkillsSheetFooter
            disabled={!chosen.length}
            onInsert={() => applyLoad(onInsert)}
            onLoadForSession={() => applyLoad(onLoadForSession)}
          />
        </View>
      </View>
    </Modal>
  );
});

const sheetStyles = StyleSheet.create({
  sheet: {
    maxHeight: '84%',
    gap: spacing.sm,
  },
  searchInput: {
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    backgroundColor: colors.bgInput,
    color: colors.textPrimary,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    fontSize: fonts.sizeSm,
  },
  sourceRow: {
    flexDirection: 'row',
    gap: spacing.xs,
    paddingVertical: 2,
  },
  sourceChip: {
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.bgCard,
  },
  sourceChipActive: {
    borderColor: colors.accent,
    backgroundColor: colors.accent + '28',
  },
  sourceChipText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  sourceChipTextActive: {
    color: colors.textPrimary,
  },
  list: {
    gap: spacing.sm,
    paddingBottom: spacing.xs,
  },
  row: {
    padding: spacing.sm + 2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.bgCard,
    gap: spacing.xs + 2,
  },
  rowSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.accent + '18',
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.xs,
  },
  identity: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  checkbox: {
    width: 18,
    height: 18,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: colors.textMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxChecked: {
    borderColor: colors.accent,
    backgroundColor: colors.accent,
  },
  checkboxMark: {
    color: colors.textPrimary,
    fontSize: 10,
    fontWeight: '800',
  },
  badge: {
    paddingHorizontal: spacing.xs + 2,
    paddingVertical: 1,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.bgSurface,
  },
  badgeText: {
    color: colors.textSecondary,
    fontSize: 10,
    fontWeight: '600',
  },
  rowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  actionBtn: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.bgSurface,
  },
  actionBtnText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  runBtn: {
    borderColor: colors.accent,
    backgroundColor: colors.accent + '28',
  },
  runBtnText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  description: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    lineHeight: 17,
  },
  argsInput: {
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radii.sm,
    backgroundColor: colors.bgInput,
    color: colors.textPrimary,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs + 2,
    fontSize: fonts.sizeXs,
    fontFamily: 'monospace',
  },
});
