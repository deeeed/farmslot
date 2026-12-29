import type { EvalBenchResult, EvalBenchRollup, EvalBenchTrial } from '../contracts/eval-bench.js';
import { evalReviewOutputText } from '../contracts/eval-review.js';
import { resolveEvalHarnessIdentity } from '../contracts/harness-profile.js';

const SOLVED = new Set(['MATCHES-REF', 'ACCEPTABLE-ALT']);

/** The judge's verdict, with the finding counts of a review trial. */
export function evalBenchVerdictText(
  trial: Pick<EvalBenchTrial, 'unscored' | 'verdict' | 'reviewOutput'>,
): string {
  const verdict = trial.unscored ? `Unscored: ${trial.unscored}` : (trial.verdict ?? 'Unjudged');
  return trial.reviewOutput ? `${verdict} · ${evalReviewOutputText(trial.reviewOutput)}` : verdict;
}

/** `hosted · high · strict.md`: what sets an arm apart beside its harness and model. */
export function evalBenchArmText({
  route,
  effort,
  checklist,
}: Pick<EvalBenchTrial, 'route' | 'effort' | 'checklist'>): string {
  return [route, effort, checklist].filter(Boolean).join(' · ');
}

/** `7 findings in 2 reviews`; null for an arm without a counted review. */
export function evalBenchReviewsText({ reviews }: Pick<EvalBenchRollup, 'reviews'>): string | null {
  if (!reviews) return null;
  const { trials, findings } = reviews;
  return `${findings} finding${findings === 1 ? '' : 's'} in ${trials} review${trials === 1 ? '' : 's'}`;
}

export type EvalBenchRollupGroupBy = 'harness-model' | 'model';

export interface EvalBenchRollupOptions {
  groupBy?: EvalBenchRollupGroupBy;
}

/** Adds what a trial ran on and measured to its arm, whatever its verdict. */
function addMeasures(row: EvalBenchRollup, trial: EvalBenchTrial): void {
  if (row.trials === 1 && trial.runner) row.runner = trial.runner;
  else if (row.runner !== trial.runner) delete row.runner;
  if (trial.reviewOutput) {
    const { trials: reviewed, findings } = row.reviews ?? { trials: 0, findings: 0 };
    row.reviews = { trials: reviewed + 1, findings: findings + trial.reviewOutput.findings };
  }
  // Include spending on unsuccessful or cancelled trials; null is never free.
  if (trial.usage.costUsd !== null) {
    row.costUsd += trial.usage.costUsd;
    row.pricedTrials++;
  }
  if (trial.usage.turns !== null) {
    row.turns += trial.usage.turns;
    row.measuredTurnTrials++;
  }
}

export function evalBenchRollups(
  trials: readonly EvalBenchTrial[],
  options?: EvalBenchRollupOptions,
): EvalBenchRollup[] {
  const groupBy: EvalBenchRollupGroupBy = options?.groupBy ?? 'harness-model';
  const groups = new Map<
    string,
    {
      row: EvalBenchRollup;
      cases: Set<string>;
      harnesses: Set<string>;
      versions: Set<string>;
      hasRecorded: boolean;
      hasInferred: boolean;
    }
  >();
  for (const trial of trials) {
    const harness = resolveEvalHarnessIdentity({
      harnessProfile: trial.harnessProfile,
      runner: trial.runner,
      route: trial.route,
    });
    const extensionVersion = trial.harnessProfile?.extensionVersion ?? '';
    // Route and effort are part of an arm. In harness-model mode, harness profile,
    // extension version, and recorded-vs-inferred provenance stay distinct too.
    const arm = [trial.modelId, trial.route, trial.effort, trial.checklist];
    const provenance = [harness.id, extensionVersion, harness.inferred ? 'inferred' : 'recorded'];
    const key = JSON.stringify([
      trial.problemType,
      ...(groupBy === 'model' ? [] : provenance),
      ...arm,
    ]);
    let group = groups.get(key);
    if (!group) {
      group = {
        cases: new Set(),
        harnesses: new Set([harness.id]),
        versions: new Set([extensionVersion]),
        hasRecorded: !harness.inferred,
        hasInferred: harness.inferred,
        row: {
          problemType: trial.problemType,
          model: trial.model,
          modelId: trial.modelId,
          route: trial.route,
          effort: trial.effort,
          ...(trial.checklist ? { checklist: trial.checklist } : {}),
          harnessId: harness.id,
          harnessLabel: harness.label,
          harnessInferred: harness.inferred,
          ...(trial.harnessProfile ? { harnessProfile: trial.harnessProfile } : {}),
          trials: 0,
          cases: 0,
          scored: 0,
          solved: 0,
          mergeable: 0,
          mergeabilityKnown: 0,
          unscored: 0,
          costUsd: 0,
          pricedTrials: 0,
          turns: 0,
          measuredTurnTrials: 0,
        },
      };
      groups.set(key, group);
    } else {
      group.harnesses.add(harness.id);
      group.versions.add(extensionVersion);
      if (harness.inferred) group.hasInferred = true;
      else group.hasRecorded = true;
      if (group.harnesses.size > 1) {
        group.row.harnessId = 'multiple';
        group.row.harnessLabel = `${group.harnesses.size} harnesses`;
        group.row.harnessInferred = false;
        delete group.row.harnessProfile;
      } else if (group.versions.size > 1) {
        group.row.harnessLabel = `${harness.label} (mixed versions)`;
        group.row.harnessInferred = group.hasInferred && !group.hasRecorded;
        delete group.row.harnessProfile;
      } else if (group.hasRecorded && group.hasInferred) {
        group.row.harnessLabel = `${harness.label} (mixed provenance)`;
        group.row.harnessInferred = false;
        delete group.row.harnessProfile;
      } else {
        group.row.harnessInferred = group.hasInferred && !group.hasRecorded;
        if (!group.row.harnessProfile && trial.harnessProfile) {
          group.row.harnessProfile = trial.harnessProfile;
        }
      }
    }
    const { row, cases } = group;
    row.trials++;
    cases.add(
      JSON.stringify([trial.dataset, trial.item, trial.reference.repo, trial.reference.head]),
    );
    const scored = !trial.unscored && !!trial.verdict && trial.verdict !== 'pending';
    if (scored) {
      row.scored++;
      if (SOLVED.has(trial.verdict!)) row.solved++;
      if (trial.mergeable && /^(yes|no)\b/i.test(trial.mergeable)) {
        row.mergeabilityKnown++;
        if (/^yes\b/i.test(trial.mergeable)) row.mergeable++;
      }
    } else row.unscored++;
    addMeasures(row, trial);
  }
  return [...groups.values()]
    .map(({ row, cases }) => ({ ...row, cases: cases.size }))
    .sort(
      (a, b) =>
        a.problemType.localeCompare(b.problemType) ||
        a.model.localeCompare(b.model) ||
        (a.harnessId ?? '').localeCompare(b.harnessId ?? '') ||
        (a.harnessProfile?.extensionVersion ?? '').localeCompare(
          b.harnessProfile?.extensionVersion ?? '',
        ) ||
        a.route.localeCompare(b.route) ||
        (a.checklist ?? '').localeCompare(b.checklist ?? '') ||
        a.effort.localeCompare(b.effort),
    );
}

export function evalBenchCostSaving(trial: EvalBenchTrial): number | null {
  const original = trial.original?.usage.costUsd;
  const candidate = trial.usage.costUsd;
  return original != null && original > 0 && candidate !== null
    ? (original - candidate) / original
    : null;
}

/**
 * What is wrong with the imported benchmark archive; null while it is read, or when it is fine. An
 * app can still hold the records it read before the archive went away.
 * Live trials never depend on it, so a screen prints this beside them instead of an error page.
 */
export function evalBenchArchiveNotice({
  data,
  error,
}: {
  data?: Pick<EvalBenchResult, 'configured'>;
  error?: { code?: string; message: string };
}): string | null {
  if (!error)
    return data && !data.configured
      ? 'No external benchmark archive is attached to this gateway.'
      : null;
  return error.code === 'BENCHMARK_SOURCE_UNREADABLE'
    ? 'The external benchmark archive is configured but its files are unavailable on this gateway.'
    : `The external benchmark archive could not be read: ${error.message}`;
}
