import React, { useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  EVAL_LAUNCH_VIEW,
  EVAL_REVIEW_RETRY_CHOICES,
  EVAL_UNJUDGED_LABEL,
  evalCaseReviewRetries,
  type EvalDatasetGetResult,
  evalLaunchReview,
  type EvalLinkedArm,
  type EvalLinkedPlan,
  evalMatrixSummary,
  evalNoRecipesProblem,
  evalReviewRetriesHelp,
  type EvalSuiteCapGetResult,
  evalSuiteCapGroupId,
  Methods,
  setEvalJudge,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';
import { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { useViewState } from '../../../components/view-state';
import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { showToast } from '../../../lib/feedback';
import { useConnectionStore } from '../../../store/connection';
import { useHeldConnection } from '../../../store/held-connection';
import { ReviewDispatchPicker } from '../../review-dispatch/ReviewDispatchPicker';
import {
  evalArmLabel,
  type EvalSheetArm,
  evalSheetProblems,
  launchEvalDataset,
  linkedPlanProblem,
  plannedCases,
} from '../launch-eval-dataset';
import { evalsStyles as styles } from '../styles/evals.styles';

import { EvalButton } from './EvalButton';
import { NoRecipesChoice } from './NoRecipesChoice';

interface DraftArm {
  id: string;
  label?: string;
  noRecipes?: boolean;
  picker: ReviewDispatchViewModel;
}

const newArm = (index: number): DraftArm => ({
  id: `arm-${index}`,
  picker: new ReviewDispatchViewModel({ context: { allowedActions: ['configure'] } }),
});

function linkedArm({ id, label, runner, model, noRecipes }: EvalLinkedArm): DraftArm {
  const picker = new ReviewDispatchViewModel({
    context: { allowedActions: ['configure'], minRows: 0 },
  });
  picker.addRow({ runner, ...(model ? { model } : {}) });
  return { id, label, noRecipes, picker };
}

/** The arms a linked plan names, or one to choose; `plan` then says what could not be read. */
function startingArms(plan: EvalLinkedPlan | null): {
  drafts: DraftArm[];
  plan: EvalLinkedPlan | null;
} {
  if (!plan?.arms.length || plan.unsupported.length) return { drafts: [newArm(1)], plan };
  try {
    return { drafts: plan.arms.map(linkedArm), plan };
  } catch (_error) {
    // The picker refuses a runner or model this app does not list. The sheet then blocks the
    // launch and says why, rather than running another arm.
    const unsupported = ['a runner or model this app does not list'];
    return { drafts: [newArm(1)], plan: { ...plan, unsupported } };
  }
}

const sheetArm = ({ id, label, noRecipes, picker }: DraftArm): EvalSheetArm => {
  const { runner, model } = picker.toSelection();
  return { id, label, noRecipes, runner: runner ?? '', model: model ?? '' };
};

/** Arms under edit; each keeps its own runner and model picker. */
function useArms(linked: EvalLinkedPlan | null) {
  const next = useRef(2);
  const [start] = useState(() => startingArms(linked));
  const [drafts, setDrafts] = useState(start.drafts);
  const [, repaint] = useState(0);
  return {
    plan: start.plan,
    drafts,
    arms: drafts.map(sheetArm),
    changed: () => repaint((revision) => revision + 1),
    add: () => setDrafts((current) => [...current, newArm(next.current++)]),
    toggleNoRecipes: (id: string) =>
      setDrafts((current) =>
        current.map((draft) =>
          draft.id === id ? { ...draft, noRecipes: !draft.noRecipes } : draft,
        ),
      ),
    remove: (id: string) => setDrafts((current) => current.filter((draft) => draft.id !== id)),
  };
}

function useSlotCap(datasetId: string) {
  const query = useMemo(
    () =>
      resourceQuery<EvalSuiteCapGetResult>(Methods.EVAL_SUITE_CAP_GET, {
        capGroupId: evalSuiteCapGroupId(datasetId),
      }),
    [datasetId],
  );
  const { data, error } = useResourceQuery(query);
  const [edited, setCap] = useState<number | null>(null);
  return { cap: edited ?? data?.cap, edited, setCap, error: error?.message };
}

function RetryChoices({
  value,
  onSelect,
}: {
  value: string;
  onSelect: (value: (typeof EVAL_REVIEW_RETRY_CHOICES)[number]) => void;
}) {
  return (
    <View style={styles.choices}>
      {EVAL_REVIEW_RETRY_CHOICES.map((choice) => {
        const selected = choice === value;
        return (
          <Pressable
            key={choice}
            testID={`evals-retries-${choice}`}
            accessibilityRole="button"
            accessibilityLabel={`${choice} fix rounds`}
            accessibilityState={{ selected }}
            style={[styles.choice, selected && styles.choiceSelected]}
            onPress={() => onSelect(choice)}
          >
            <Text style={[styles.choiceText, selected && styles.choiceTextSelected]}>{choice}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function CapStepper({ cap, onChange }: { cap: number; onChange: (cap: number) => void }) {
  return (
    <View style={styles.stepper}>
      <Pressable
        testID="evals-cap-less"
        accessibilityRole="button"
        accessibilityLabel="Fewer parallel slots"
        disabled={cap <= 1}
        style={[styles.stepperButton, cap <= 1 && styles.buttonDisabled]}
        onPress={() => onChange(cap - 1)}
      >
        <Text style={styles.choiceText}>−</Text>
      </Pressable>
      <Text testID="evals-cap" style={styles.total}>
        {cap}
      </Text>
      <Pressable
        testID="evals-cap-more"
        accessibilityRole="button"
        accessibilityLabel="More parallel slots"
        style={styles.stepperButton}
        onPress={() => onChange(cap + 1)}
      >
        <Text style={styles.choiceText}>+</Text>
      </Pressable>
    </View>
  );
}

function ArmsEditor({
  arms,
  busy,
  noRecipesProblem,
}: {
  arms: ReturnType<typeof useArms>;
  busy: boolean;
  noRecipesProblem: string | null;
}) {
  return (
    <View style={styles.section}>
      <Text style={styles.heading}>Arms</Text>
      {arms.drafts.map((draft, index) => (
        <View key={draft.id} style={styles.card}>
          <View style={styles.spread}>
            <Text testID="evals-arm-summary" style={[styles.title, styles.grow]}>
              {evalArmLabel(arms.arms[index])}
            </Text>
            {arms.drafts.length > 1 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Remove arm ${index + 1}`}
                hitSlop={12}
                onPress={() => arms.remove(draft.id)}
              >
                <Text style={styles.link}>Remove</Text>
              </Pressable>
            ) : null}
          </View>
          <ReviewDispatchPicker
            model={draft.picker}
            review={false}
            runnerModelOnly
            disabled={busy}
            testID={`evals-${draft.id}`}
            onChange={arms.changed}
          />
          <NoRecipesChoice
            id={draft.id}
            selected={draft.noRecipes === true}
            problem={noRecipesProblem}
            busy={busy}
            onToggle={() => arms.toggleNoRecipes(draft.id)}
          />
        </View>
      ))}
      <EvalButton
        label="Add another arm"
        testID="evals-add-arm"
        disabled={busy}
        onPress={arms.add}
      />
    </View>
  );
}

function LaunchForm({
  data,
  plan,
  onLaunched,
}: {
  data: EvalDatasetGetResult;
  plan: EvalLinkedPlan | null;
  onLaunched: () => void;
}) {
  const view = useViewState();
  const connected = useHeldConnection();
  const retries = view.get(EVAL_LAUNCH_VIEW.retries);
  // A link from Command Center can leave the judge out; this sheet has to launch the same trials.
  const review = evalLaunchReview(view);
  const { datasetId } = data.dataset;
  const arms = useArms(plan);
  const cases = plannedCases(data.cases, plan);
  const slotCap = useSlotCap(datasetId);
  const [busy, setBusy] = useState(false);
  const [failures, setFailures] = useState<string[]>([]);
  const problems = evalSheetProblems(cases, arms.arms, arms.plan);
  const trials = cases.length * arms.arms.length;
  const fixed = cases.some(
    ({ taskProfile }) => evalCaseReviewRetries(taskProfile, 1) === undefined,
  );

  const launch = async () => {
    const { client } = useConnectionStore.getState();
    if (!client) return;
    setBusy(true);
    setFailures([]);
    try {
      const outcome = await launchEvalDataset({
        datasetId,
        cases,
        arms: arms.arms,
        ...review,
        cap: slotCap.edited ?? undefined,
        client,
      });
      setFailures(outcome.failures);
      if (outcome.queued)
        showToast({ title: `${outcome.queued} of ${trials} trials queued`, tone: 'success' });
      if (!outcome.failures.length) onLaunched();
    } catch (error) {
      setFailures([error instanceof Error ? error.message : String(error)]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheetScrollView testID="evals-launch-scroll" contentContainerStyle={styles.sheet}>
      <Text testID="evals-matrix" style={styles.total}>
        {evalMatrixSummary(cases.length, arms.arms.length)}
      </Text>
      {linkedPlanProblem(arms.plan).map((problem) => (
        <Text key={problem} testID="evals-plan-refused" style={styles.warn}>
          {problem}
        </Text>
      ))}
      <ArmsEditor arms={arms} busy={busy} noRecipesProblem={evalNoRecipesProblem(cases)} />
      <View style={styles.section}>
        <Text style={styles.heading}>Review fix rounds</Text>
        <RetryChoices
          value={review.review === false ? '' : retries}
          onSelect={(next) =>
            view.update((values) => {
              setEvalJudge(values, 'on');
              values.set(EVAL_LAUNCH_VIEW.retries, next);
            }, 'replace')
          }
        />
        <Text style={styles.body}>
          {review.review === false
            ? `${EVAL_UNJUDGED_LABEL}, as this link asks. Pick a number of rounds to judge the trials.`
            : evalReviewRetriesHelp(Number(retries))}
          {fixed ? ' Proof and review cases always run without fix rounds.' : ''}
        </Text>
      </View>
      <View style={styles.spread}>
        <View style={styles.grow}>
          <Text style={styles.heading}>Parallel slot cap</Text>
          <Text style={slotCap.error ? styles.error : styles.body}>
            {slotCap.error ?? 'The rest wait in the queue.'}
          </Text>
        </View>
        {slotCap.cap === undefined ? (
          <Text style={styles.body}>{slotCap.error ? 'Unavailable' : 'Reading…'}</Text>
        ) : (
          <CapStepper cap={slotCap.cap} onChange={slotCap.setCap} />
        )}
      </View>
      {problems.map((problem) => (
        <Text key={problem} style={styles.warn}>
          {problem}
        </Text>
      ))}
      {failures.map((failure) => (
        <Text key={failure} testID="evals-launch-failure" style={styles.error}>
          {failure}
        </Text>
      ))}
      <EvalButton
        primary
        testID="evals-launch-confirm"
        label={busy ? 'Launching…' : `Launch ${trials} trial${trials === 1 ? '' : 's'}`}
        disabled={busy || !connected || slotCap.cap === undefined || problems.length > 0}
        onPress={() => void launch()}
      />
    </BottomSheetScrollView>
  );
}

export function LaunchSheet({
  visible,
  data,
  plan,
  planKey,
  onClose,
  onLaunched,
}: {
  visible: boolean;
  data?: EvalDatasetGetResult;
  /** What a Command Center link planned; null launches every case with arms chosen here. */
  plan: EvalLinkedPlan | null;
  planKey: string;
  onClose: () => void;
  onLaunched: () => void;
}) {
  return (
    <BottomSheet
      visible={visible}
      testID="evals-launch-sheet"
      onClose={onClose}
      header={
        <BottomSheetHeader
          title="Launch dataset"
          subtitle={data?.dataset.label}
          closeTestID="evals-launch-close"
          onClose={onClose}
        />
      }
    >
      {data ? (
        <LaunchForm key={planKey} data={data} plan={plan} onLaunched={onLaunched} />
      ) : (
        <Text style={[styles.body, styles.sheet]}>Reading dataset…</Text>
      )}
    </BottomSheet>
  );
}
