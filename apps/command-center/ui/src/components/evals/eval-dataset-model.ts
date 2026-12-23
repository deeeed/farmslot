import {
  type EVAL_DATASET_VIEW,
  evalBenchRollups,
  type EvalBenchTrial,
  type EvalDatasetCase,
  type EvalDatasetGetResult,
  resolveEvalHarnessIdentity,
  type RunListRow,
} from '@farmslot/protocol';

export function caseSource({ source }: EvalDatasetCase): string {
  switch (source.kind) {
    case 'merged-pr':
      return `${source.repo}#${source.prNumber}`;
    case 'git-ref':
      return [source.repository, source.ref].filter(Boolean).join(' · ');
    case 'prior-run':
      return source.runId;
    case 'package':
      return source.packageId;
  }
}

type Axis = ReturnType<typeof EVAL_DATASET_VIEW.axis.read>;

export interface EvalArm {
  id: string;
  label: string;
  detail: string;
  byCase: Map<string, EvalBenchTrial[]>;
  solved: number;
  scored: number;
}

// Imported receipts have no strategy fingerprint. Never associate by display label or array position.
function trialArm(trial: EvalBenchTrial, axis: Axis) {
  const harness = resolveEvalHarnessIdentity(trial);
  const { waveId, modelId, route, effort, mmHarnessVersion, skillsSha, farmslotSha } = trial;
  const version = trial.harnessProfile?.extensionVersion;
  const dimension = {
    wave: waveId,
    model: trial.model,
    harness: [harness.label, version, mmHarnessVersion].filter(Boolean).join(' '),
    host: trial.host ?? 'Unknown host',
  };
  return {
    id: JSON.stringify([
      axis === 'host' ? trial.host : null,
      waveId,
      modelId,
      route,
      effort,
      harness.id,
      harness.inferred,
      version,
      mmHarnessVersion,
      skillsSha,
      farmslotSha,
    ]),
    label: [dimension[axis], axis === 'model' ? waveId : trial.model].filter(Boolean).join(' · '),
    detail: [
      axis === 'host' || axis === 'harness' ? waveId : null,
      axis !== 'harness' ? dimension.harness : null,
      route,
      effort,
      skillsSha?.slice(0, 8),
      farmslotSha?.slice(0, 8),
    ]
      .filter(Boolean)
      .join(' · '),
  };
}

function matches(entry: EvalDatasetCase, trial: EvalBenchTrial) {
  if (entry.taskProfile !== trial.problemType) return false;
  const { source } = entry;
  return (
    source.kind !== 'merged-pr' ||
    (source.repo === trial.reference.repo && source.prNumber === trial.reference.pr)
  );
}

export function datasetMatrix(
  data: EvalDatasetGetResult,
  trials: readonly EvalBenchTrial[],
  strict: boolean,
  host: string,
  axis: Axis = 'wave',
) {
  const entries = new Map(data.cases.map((entry) => [entry.caseId, entry]));
  const arms = new Map<string, EvalArm>();
  const hosts = new Set<string>();
  let counted = 0;
  for (const trial of trials) {
    const entry = entries.get(trial.item);
    if (trial.dataset !== data.dataset.datasetId || !entry || !matches(entry, trial)) continue;
    if (trial.host) hosts.add(trial.host);
    const identity = trialArm(trial, axis);
    let arm = arms.get(identity.id);
    if (!arm) {
      arm = { ...identity, byCase: new Map(), solved: 0, scored: 0 };
      arms.set(identity.id, arm);
    }
    if ((strict && trial.strictUnnudged !== true) || (host && trial.host !== host)) continue;
    const cell = arm.byCase.get(entry.caseId) ?? [];
    cell.push(trial);
    arm.byCase.set(entry.caseId, cell);
    const [score] = evalBenchRollups([trial]);
    arm.solved += score.solved;
    arm.scored += score.scored;
    counted++;
  }
  const columns = [...arms.values()];
  if (axis !== 'wave') columns.sort((a, b) => a.label.localeCompare(b.label));
  return { arms: columns, hosts: [...hosts].sort(), counted };
}

export function hasMiss(entry: EvalDatasetCase, arms: EvalArm[]) {
  return arms.some((arm) =>
    arm.byCase.get(entry.caseId)?.some((t) => {
      const [score] = evalBenchRollups([t]);
      return score.scored > score.solved;
    }),
  );
}

export function relativeVerdict(trial: EvalBenchTrial, baseline: EvalBenchTrial[] = []) {
  if (baseline.length !== 1) return '';
  const [base] = baseline;
  if (JSON.stringify(base.reference) !== JSON.stringify(trial.reference))
    return 'Different reference';
  const [a] = evalBenchRollups([base]);
  const [b] = evalBenchRollups([trial]);
  if (!a.scored || !b.scored) return '';
  return a.solved === b.solved ? 'Parity' : b.solved ? 'Flip +' : 'Regression';
}

type LiveRow = Pick<
  RunListRow,
  'project' | 'familyId' | 'ticketOrPr' | 'flowType' | 'completionPolicy' | 'archivedAt'
>;
export function liveFamilies<T extends LiveRow>(runs: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const run of runs) {
    if (run.archivedAt || run.completionPolicy !== 'hold-for-promotion') continue;
    const key = JSON.stringify([run.project, run.familyId, run.ticketOrPr, run.flowType]);
    const group = groups.get(key) ?? [];
    group.push(run);
    groups.set(key, group);
  }
  return [...groups.values()];
}

// Intake is a CLI receipt, not a separate gateway method. A local receipt never leaves this view.
export function intakeReceipt(raw: unknown, entry: EvalDatasetCase) {
  const input =
    raw &&
    typeof raw === 'object' &&
    'command' in raw &&
    raw.command === 'eval.intake' &&
    'status' in raw &&
    raw.status === 'ok' &&
    'data' in raw
      ? raw.data
      : raw;
  if (
    !input ||
    typeof input !== 'object' ||
    !('objectiveHash' in input) ||
    input.objectiveHash !== entry.objectiveHash ||
    !('cleanedText' in input) ||
    typeof input.cleanedText !== 'string' ||
    (entry.problemStatement != null && input.cleanedText !== entry.problemStatement) ||
    !('originalText' in input) ||
    typeof input.originalText !== 'string' ||
    !('beforeAfterDiff' in input) ||
    typeof input.beforeAfterDiff !== 'string'
  )
    return null;
  return { before: input.originalText, after: input.cleanedText, diff: input.beforeAfterDiff };
}
