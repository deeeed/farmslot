import React, { useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import {
  parseWorkGraphGoalForm,
  WORK_GRAPH_GOAL_ACTIVATION_PHRASE,
  type WorkGraphExecutionPolicy,
  workGraphGoalActivationDigest,
  workGraphGoalControls,
  workGraphGoalFormFromPolicy,
  type WorkGraphGoalFormInput,
  workGraphGoalStatusView,
  type WorkGraphProjection,
} from '@farmslot/protocol';

import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { colors, fonts, radii, spacing } from '../../lib/theme';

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
  const [form, setForm] = useState<WorkGraphGoalFormInput>(() =>
    workGraphGoalFormFromPolicy(projection.graph.executionPolicy),
  );
  const [error, setError] = useState('');
  const patch = (next: Partial<WorkGraphGoalFormInput>) => setForm((cur) => ({ ...cur, ...next }));
  const save = () => {
    // Shared parser: the same caps validation the gateway runs.
    const parsed = parseWorkGraphGoalForm(projection.graph.id, form);
    setError(parsed.ok ? '' : parsed.error);
    if (parsed.ok) void onSubmit({ kind: 'configure', params: parsed.params });
  };
  const field = (label: string, key: 'maxConcurrentSlots' | 'maxSpendUsd' | 'maxDurationMin') => (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        testID={`companion-plan-goal-${key}`}
        style={styles.input}
        keyboardType="numeric"
        editable={!busy}
        value={form[key]}
        onChangeText={(value) => patch({ [key]: value })}
        placeholder="none"
        placeholderTextColor={colors.textMuted}
      />
    </View>
  );
  return (
    <View style={styles.form}>
      <View style={styles.row}>
        {field('Slots', 'maxConcurrentSlots')}
        {field('Spend $', 'maxSpendUsd')}
        {field('Minutes', 'maxDurationMin')}
      </View>
      <SegmentedControl
        size="sm"
        options={FAILURE_OPTIONS}
        value={form.onFailure}
        onChange={(onFailure) => patch({ onFailure })}
      />
      <View style={styles.row}>
        <Switch
          testID="companion-plan-goal-graduate"
          value={form.graduateToLongTermPrMonitor}
          disabled={busy}
          onValueChange={(graduateToLongTermPrMonitor) => patch({ graduateToLongTermPrMonitor })}
          trackColor={{ false: colors.bgCardHover, true: colors.accent }}
          thumbColor={colors.textPrimary}
        />
        <Text style={[styles.meta, styles.flexOne]}>Hand open PRs to the long-term PR monitor</Text>
      </View>
      <Text style={styles.meta}>Caps limit new dispatch; running work finishes.</Text>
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

/** Typed-phrase approval; keyed by digest so a changed draft clears the typed phrase. */
function GoalActivateForm({
  graphId,
  digest,
  busy,
  onSubmit,
}: {
  graphId: string;
  digest: string;
  busy: boolean;
  onSubmit: (command: PlanGoalCommand) => Promise<boolean>;
}) {
  const [phrase, setPhrase] = useState('');
  const ready = workGraphGoalControls(undefined, phrase).phraseMatches;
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
              params: { graphId, policyDigest: digest, typedPhrase: phrase.trim() },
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

function GoalStatus({ policy }: { policy: WorkGraphExecutionPolicy | undefined }) {
  if (!policy)
    return (
      <>
        <Text style={styles.title}>No AFK goal</Text>
        <Text style={styles.meta}>Set slot and budget caps to run this graph AFK.</Text>
      </>
    );
  const view = workGraphGoalStatusView(policy);
  return (
    <>
      <Text style={view.state === 'exhausted' ? styles.warnTitle : styles.title}>
        AFK goal: {view.state}
      </Text>
      <Text style={styles.meta}>
        {view.slots} · {view.spend} · {view.duration} · onFailure: {view.onFailure}
      </Text>
      {view.hold ? <Text style={styles.meta}>{view.hold}</Text> : null}
      {policy.held ? (
        <Text style={styles.meta}>Approved caps still enforced until this draft is approved</Text>
      ) : null}
      {policy.exhaustedReason ? <Text style={styles.error}>{policy.exhaustedReason}</Text> : null}
    </>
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
  const { canActivate, canPause } = workGraphGoalControls(policy);
  const digest = policy ? workGraphGoalActivationDigest(policy) : '';
  return (
    <View style={styles.panel} testID={`companion-plan-goal-${projection.graph.id}`}>
      <View style={styles.rowBetween}>
        <View style={styles.flexOne}>
          <GoalStatus policy={policy} />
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
      {canActivate && digest ? (
        <GoalActivateForm
          key={digest}
          graphId={projection.graph.id}
          digest={digest}
          busy={busy}
          onSubmit={onGoalCommand}
        />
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
