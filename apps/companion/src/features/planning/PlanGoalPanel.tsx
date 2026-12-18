import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  livePlanGoalSummary,
  type NodeFailurePolicy,
  parseWorkGraphGoalCaps,
  WORK_GRAPH_GOAL_ACTIVATION_PHRASE,
  workGraphGoalPolicyDigest,
  type WorkGraphProjection,
} from '@farmslot/protocol';

import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { colors, fonts, radii, spacing } from '../../lib/theme';

import { planGoalControls } from './plan-graph-node-model';
import type { PlanGoalCommand } from './use-plan-goal-actions';

const FAILURE_OPTIONS = (['isolate', 'skip-dependents', 'halt'] as const).map((value) => ({
  value,
  label: value,
  testID: `companion-plan-goal-failure-${value}`,
}));

function GoalConfigureForm({
  projection,
  busy,
  onSubmit,
}: {
  projection: WorkGraphProjection;
  busy: boolean;
  onSubmit: (command: PlanGoalCommand) => Promise<boolean>;
}) {
  const policy = projection.graph.executionPolicy;
  const [slots, setSlots] = useState(String(policy?.maxConcurrentSlots ?? 1));
  const [spend, setSpend] = useState(policy?.maxSpendUsd?.toString() ?? '');
  const [duration, setDuration] = useState(policy?.maxDurationMin?.toString() ?? '');
  const [onFailure, setOnFailure] = useState<NodeFailurePolicy>(policy?.onFailure ?? 'isolate');
  const [error, setError] = useState('');
  const save = () => {
    const optional = (raw: string) => (raw.trim() ? Number(raw.trim()) : null);
    const params = {
      graphId: projection.graph.id,
      maxConcurrentSlots: Number(slots.trim()),
      waitPolicy: 'free-slot' as const,
      onFailure,
      maxSpendUsd: optional(spend),
      maxDurationMin: optional(duration),
    };
    // Same validator the gateway runs, so the form rejects exactly what the gateway rejects.
    const parsed = parseWorkGraphGoalCaps(params);
    setError(parsed.ok ? '' : parsed.error);
    if (parsed.ok) void onSubmit({ kind: 'configure', params });
  };
  const field = (label: string, value: string, onChange: (next: string) => void, id: string) => (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        testID={`companion-plan-goal-${id}`}
        style={styles.input}
        keyboardType="numeric"
        editable={!busy}
        value={value}
        onChangeText={onChange}
        placeholder="none"
        placeholderTextColor={colors.textMuted}
      />
    </View>
  );
  return (
    <View style={styles.form}>
      <View style={styles.row}>
        {field('Slots', slots, setSlots, 'slots')}
        {field('Spend $', spend, setSpend, 'spend')}
        {field('Minutes', duration, setDuration, 'duration')}
      </View>
      <SegmentedControl
        size="sm"
        options={FAILURE_OPTIONS}
        value={onFailure}
        onChange={setOnFailure}
      />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Pressable
        testID="companion-plan-goal-save"
        accessibilityRole="button"
        style={styles.secondaryBtn}
        disabled={busy}
        onPress={save}
      >
        <Text style={styles.secondaryBtnText}>Save draft</Text>
      </Pressable>
    </View>
  );
}

function GoalActivateForm({
  projection,
  busy,
  onSubmit,
}: {
  projection: WorkGraphProjection;
  busy: boolean;
  onSubmit: (command: PlanGoalCommand) => Promise<boolean>;
}) {
  const [phrase, setPhrase] = useState('');
  const policy = projection.graph.executionPolicy;
  if (!policy) return null;
  const digest = workGraphGoalPolicyDigest(policy);
  const ready = phrase.trim() === WORK_GRAPH_GOAL_ACTIVATION_PHRASE;
  return (
    <View style={styles.form}>
      <Text style={styles.meta} selectable>
        Approve digest {digest} by typing {WORK_GRAPH_GOAL_ACTIVATION_PHRASE}
      </Text>
      <View style={styles.row}>
        <TextInput
          testID="companion-plan-goal-phrase"
          style={[styles.input, styles.flexOne]}
          autoCapitalize="characters"
          autoCorrect={false}
          editable={!busy}
          value={phrase}
          onChangeText={setPhrase}
          placeholder={WORK_GRAPH_GOAL_ACTIVATION_PHRASE}
          placeholderTextColor={colors.textMuted}
        />
        <Pressable
          testID="companion-plan-goal-activate"
          accessibilityRole="button"
          style={[styles.primaryBtn, !ready && styles.disabled]}
          disabled={busy || !ready}
          onPress={() =>
            void onSubmit({
              kind: 'activate',
              params: {
                graphId: projection.graph.id,
                policyDigest: digest,
                typedPhrase: phrase.trim(),
              },
            }).then((done) => {
              if (done) setPhrase('');
            })
          }
        >
          <Text style={styles.primaryBtnText}>Activate</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** AFK goal budget status for one graph, with configure, typed-phrase activate and pause. */
export const PlanGoalPanel = React.memo(function PlanGoalPanel({
  projection,
  busy,
  onGoalCommand,
}: {
  projection: WorkGraphProjection;
  busy: boolean;
  onGoalCommand: (command: PlanGoalCommand) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const policy = projection.graph.executionPolicy;
  const goal = livePlanGoalSummary(projection);
  const { canActivate, canPause } = planGoalControls(policy);
  return (
    <View style={styles.panel} testID={`companion-plan-goal-${projection.graph.id}`}>
      <View style={styles.rowBetween}>
        <View style={styles.flexOne}>
          <Text style={goal?.tone === 'attention' ? styles.warnTitle : styles.title}>
            {goal?.label ?? 'No AFK goal'}
          </Text>
          <Text style={styles.meta}>
            {goal?.detail ?? 'Set slot and budget caps to run this graph AFK.'}
          </Text>
          {policy?.exhaustedReason ? (
            <Text style={styles.error}>{policy.exhaustedReason}</Text>
          ) : null}
        </View>
        {canPause ? (
          <Pressable
            testID="companion-plan-goal-pause"
            accessibilityRole="button"
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={() => void onGoalCommand({ kind: 'pause', graphId: projection.graph.id })}
          >
            <Text style={styles.secondaryBtnText}>Pause</Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="companion-plan-goal-edit"
          accessibilityRole="button"
          style={styles.secondaryBtn}
          onPress={() => setEditing((open) => !open)}
        >
          <Text style={styles.secondaryBtnText}>
            {editing ? 'Close' : policy ? 'Caps' : 'Set up'}
          </Text>
        </Pressable>
      </View>
      {editing ? (
        <GoalConfigureForm projection={projection} busy={busy} onSubmit={onGoalCommand} />
      ) : null}
      {canActivate ? (
        <GoalActivateForm projection={projection} busy={busy} onSubmit={onGoalCommand} />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  panel: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: spacing.xs,
    marginTop: spacing.xs,
    padding: spacing.sm,
  },
  row: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  rowBetween: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  flexOne: { flex: 1 },
  form: { gap: spacing.xs },
  field: { flex: 1, gap: 2 },
  fieldLabel: { color: colors.textMuted, fontSize: 10, textTransform: 'uppercase' },
  title: { color: colors.textPrimary, fontSize: fonts.sizeXs, fontWeight: '800' },
  warnTitle: { color: colors.statusWarn, fontSize: fonts.sizeXs, fontWeight: '800' },
  meta: { color: colors.textMuted, fontFamily: fonts.mono, fontSize: fonts.sizeXs },
  error: { color: colors.statusFail, fontSize: fonts.sizeXs },
  input: {
    backgroundColor: colors.bgSurface,
    borderRadius: radii.md,
    color: colors.textPrimary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  primaryBtn: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  primaryBtnText: { color: colors.bgBase, fontSize: fonts.sizeXs, fontWeight: '900' },
  secondaryBtn: {
    alignSelf: 'flex-start',
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  secondaryBtnText: { color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '800' },
  disabled: { opacity: 0.5 },
});
