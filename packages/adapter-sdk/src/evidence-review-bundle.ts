import {
  assertEvidenceReviewBundle,
  countEvidenceCases,
  deepFreeze,
  EVIDENCE_REVIEW_BUDGETS,
  EVIDENCE_REVIEW_BUNDLE_SCHEMA,
  type EvidenceBlobRef,
  evidenceBundleBytes,
  type EvidenceCase,
  type EvidenceClip,
  type EvidenceCriterion,
  type EvidenceReviewBundle,
  type EvidenceStoryStep,
  type EvidenceVerdict,
  privateEvidenceTextIssue,
  redactPrivateOrigins,
  reduceEvidenceVerdict,
} from '@farmslot/protocol';

import type {
  RunEvidenceCriterion,
  RunEvidenceCue,
  RunEvidenceFile,
  RunEvidenceView,
} from './run-evidence-view.js';

/** What the run folder does not know: the ask, the code under review and the publication policy. */
export interface EvidenceReviewGatePackage {
  task: EvidenceReviewBundle['task'];
  repo: EvidenceReviewBundle['repo'];
  run: Pick<EvidenceReviewBundle['run'], 'recipe' | 'producer'>;
  policy: EvidenceReviewBundle['policy'];
  /** Criteria an agent derived from the ask; every other one was registered. */
  derivedCriterionIds?: ReadonlySet<string>;
}

export interface EvidenceScrubber {
  name: string;
  version: number;
  /** Cleaned text. `secret` names the rule that found a credential or a gateway, and refuses. */
  scrub(text: string): { text: string; secret?: string };
}

/** A prepared file, or why the reviewer gets a note instead of it. */
export type EvidencePreparedMedia<T> = T | { dropped: string };

export interface BuildEvidenceReviewBundleOptions {
  scrubber: EvidenceScrubber;
  /** Prepared stills by view path. */
  stills: ReadonlyMap<string, EvidencePreparedMedia<EvidenceBlobRef>>;
  /** Prepared clips by case key, see `planEvidenceReviewCases`. */
  clips?: ReadonlyMap<string, EvidencePreparedMedia<EvidenceClip>>;
}

/** One case before its media is prepared. */
export interface EvidenceReviewCasePlan {
  /** Unique in the run, for the prepared clip. */
  key: string;
  criterionId: string;
  id: string;
  label: string;
  verdict: EvidenceVerdict;
  notes: string[];
  cue: RunEvidenceCue | null;
  stillPaths: string[];
  traceIndexes: number[];
}

/** A recorded verdict that is neither proof nor failure has no proof yet, and says why. */
function caseVerdict(recorded: string | null): { verdict: EvidenceVerdict; note?: string } {
  switch (recorded) {
    case 'proven':
    case 'failed':
    case 'missing':
    case 'untestable':
      return { verdict: recorded };
    case 'awaiting-review':
      return { verdict: 'missing', note: 'The capture is waiting for a visual review.' };
    case 'weak':
      return { verdict: 'missing', note: 'The recorded proof is too weak to count.' };
    default:
      return { verdict: 'missing', note: 'The run recorded no verdict.' };
  }
}

const stillPaths = (files: readonly RunEvidenceFile[]): string[] => [
  ...new Set(files.filter((file) => file.mediaType === 'image').map((file) => file.path)),
];

const criterionStills = (criterion: RunEvidenceCriterion): string[] =>
  stillPaths([
    ...(criterion.pair ? [criterion.pair.before, criterion.pair.after] : []),
    ...criterion.files,
  ]);

/**
 * Each top-level criterion's cases: its QA checks, or the criterion itself. A parent whose own
 * verdict or proof its checks do not account for stays a case of its own, so nothing is hidden.
 */
export function planEvidenceReviewCases(
  view: Pick<RunEvidenceView, 'criteria' | 'flow'>,
): Map<string, EvidenceReviewCasePlan[]> {
  const byId = new Map(view.criteria.map((criterion) => [criterion.id, criterion]));
  const rootOf = (criterion: RunEvidenceCriterion): string => {
    const seen = new Set<string>();
    let current = criterion;
    while (current.parentId && !seen.has(current.id)) {
      seen.add(current.id);
      const parent = byId.get(current.parentId);
      if (!parent) break;
      current = parent;
    }
    return current.id;
  };
  const runId = view.flow?.recipeRunId;
  const plan = (criterion: RunEvidenceCriterion, root: string): EvidenceReviewCasePlan => {
    const { verdict, note } = caseVerdict(criterion.verdict);
    // Trace indexes of an earlier execution name that execution's steps, not this run's.
    const retained = runId
      ? (criterion.occurrences ?? []).filter((entry) => entry.recipeRunId !== runId)
      : [];
    const own =
      runId && criterion.occurrences
        ? criterion.occurrences
            .filter((entry) => entry.recipeRunId === runId)
            .map((entry) => entry.traceIndex)
        : criterion.traceIndexes;
    // A proven case shows the steps that prove it; a failed try before the one that counted
    // stays in the story. Any other case shows every try.
    const traceIndexes =
      verdict === 'proven' ? own.filter((index) => criterion.traceIndexes.includes(index)) : own;
    return {
      key: `${root}\n${criterion.id}`,
      criterionId: root,
      id: criterion.id,
      label: criterion.id === root ? 'Recorded run' : criterion.text,
      verdict,
      notes: [
        ...(criterion.note ? [criterion.note] : []),
        ...(note ? [note] : []),
        ...(retained.length
          ? [`${retained.length} checked steps are kept from an earlier recorded run.`]
          : []),
      ],
      cue: criterion.cue,
      stillPaths: criterionStills(criterion),
      traceIndexes: [...new Set(traceIndexes)],
    };
  };
  const cases = new Map<string, EvidenceReviewCasePlan[]>();
  for (const criterion of view.criteria) {
    const root = rootOf(criterion);
    cases.set(root, [...(cases.get(root) ?? []), plan(criterion, root)]);
  }
  for (const [root, plans] of cases) {
    const own = plans.find((entry) => entry.id === root);
    const checks = plans.filter((entry) => entry.id !== root);
    if (!own || !checks.length) continue;
    const covered =
      own.verdict === reduceEvidenceVerdict(checks) &&
      own.stillPaths.every((path) => checks.some((entry) => entry.stillPaths.includes(path))) &&
      own.traceIndexes.every((index) => checks.some((e) => e.traceIndexes.includes(index)));
    cases.set(root, covered ? checks : [own, ...checks]);
  }
  return cases;
}

/** Every still the bundle will show, for the host to read and encode once. */
export function evidenceReviewStillPaths(
  view: Pick<RunEvidenceView, 'criteria' | 'flow' | 'steps'>,
): string[] {
  const cases = [...planEvidenceReviewCases(view).values()].flat();
  return [
    ...new Set([
      ...cases.flatMap((entry) => entry.stillPaths),
      ...view.steps.flatMap((step) => stillPaths(step.files)),
    ]),
  ];
}

function refuse(field: string, why: string): never {
  throw Object.assign(new Error(`Evidence bundle refused: ${field} contains ${why}.`), {
    code: 'EVIDENCE_BUNDLE_PRIVATE',
  });
}

function textCleaner(scrubber: EvidenceScrubber) {
  const check = (field: string, value: string) => {
    const text = redactPrivateOrigins(value);
    const issue = privateEvidenceTextIssue(text);
    if (issue) refuse(field, issue);
    const result = scrubber.scrub(text);
    if (result.secret) refuse(field, `private data (${result.secret})`);
    return result.text;
  };
  return {
    text: check,
    /** The repository's own name is checked but kept: the pull request already shows its owner. */
    repository(field: string, value: string): string {
      check(field, value);
      return value;
    },
  };
}

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function addNote(entry: EvidenceCase, note: string): void {
  entry.note = entry.note ? `${entry.note} ${note}` : note;
}

/** Drop clips, then stills, proven cases first, until the bundle fits. Verdicts always stay. */
function fitBundleBudget(bundle: EvidenceReviewBundle): void {
  const { criteria, story } = bundle;
  const limit = EVIDENCE_REVIEW_BUDGETS.bundleBytes;
  const over = () => evidenceBundleBytes(bundle) > limit;
  const all = criteria.flatMap((criterion) => criterion.cases).reverse();
  const cases = [
    ...all.filter((entry) => entry.verdict === 'proven'),
    ...all.filter((entry) => entry.verdict !== 'proven'),
  ];
  const why = `the bundle is over its ${megabytes(limit)} limit`;
  for (const entry of cases) {
    if (!over()) return;
    if (!entry.clip) continue;
    delete entry.clip;
    addNote(entry, `Clip left out: ${why}.`);
  }
  for (const step of [...story].reverse()) {
    if (!over()) return;
    step.stills = [];
  }
  for (const entry of cases) {
    if (!over()) return;
    if (!entry.stills.length) continue;
    addNote(entry, `${entry.stills.length} stills left out: ${why}.`);
    entry.stills = [];
  }
}

/**
 * Freeze one finished run's evidence view as the portable ADR-082 bundle. Pure: the host reads
 * and encodes media first, so the same run and media always give the same bundle id.
 */
export function buildEvidenceReviewBundle(
  view: RunEvidenceView,
  gate: EvidenceReviewGatePackage,
  options: BuildEvidenceReviewBundleOptions,
): EvidenceReviewBundle {
  if (!view.run?.endedAt || (view.run.status !== 'pass' && view.run.status !== 'fail'))
    throw Object.assign(new Error('Only a finished run can be bundled.'), {
      code: 'EVIDENCE_RUN_UNFINISHED',
    });
  if (view.errors.length)
    throw Object.assign(
      // The reader's messages can quote a path or a file, so they stay here.
      new Error(
        "The run's evidence package is not valid. `farmslot recipe artifacts validate` says why.",
      ),
      { code: 'EVIDENCE_PACKAGE_INVALID' },
    );
  const clean = textCleaner(options.scrubber);
  const steps = new Map(view.steps.map((step) => [step.traceIndex, step]));
  const prepared = (paths: readonly string[], onDrop?: (why: string) => void) => {
    const refs = new Map<string, EvidenceBlobRef>();
    for (const path of paths) {
      const media = options.stills.get(path) ?? { dropped: 'the file was not prepared' };
      if ('dropped' in media) onDrop?.(media.dropped);
      else refs.set(media.sha256, media);
    }
    return [...refs.values()];
  };
  const evidenceCase = (plan: EvidenceReviewCasePlan, at: string): EvidenceCase => {
    const entry: EvidenceCase = {
      id: clean.text(`${at} id`, plan.id),
      label: clean.text(`${at} label`, plan.label),
      verdict: plan.verdict,
      expectations: plan.traceIndexes.flatMap((traceIndex) => {
        const step = steps.get(traceIndex);
        const text = step && clean.text(`${at} expectation`, step.intent || step.nodeId);
        return step && text ? [{ text, ok: step.ok, traceIndex }] : [];
      }),
      stills: [],
    };
    for (const note of plan.notes) addNote(entry, clean.text(`${at} note`, note));
    entry.stills = prepared(plan.stillPaths, (why) => addNote(entry, `Still left out: ${why}.`));
    const clip = gate.policy.mode === 'clips' ? options.clips?.get(plan.key) : undefined;
    if (clip && 'dropped' in clip) addNote(entry, `Clip left out: ${clip.dropped}.`);
    else if (clip) entry.clip = clip;
    return entry;
  };
  // Fields are named by position: an id can itself hold what the cleaner refuses.
  const criteria = [...planEvidenceReviewCases(view)].map(([id, plans], at): EvidenceCriterion => {
    const cases = plans.map((plan, index) => evidenceCase(plan, `criterion ${at} case ${index}`));
    const text = view.criteria.find((criterion) => criterion.id === id)!.text;
    return {
      id: clean.text(`criterion ${at} id`, id),
      text: clean.text(`criterion ${at} text`, text),
      registration: gate.derivedCriterionIds?.has(id) ? 'derived' : 'registered',
      verdict: reduceEvidenceVerdict(cases),
      cases,
      counts: countEvidenceCases(cases),
    };
  });
  const story = view.steps.map((step): EvidenceStoryStep => {
    const at = `step ${step.traceIndex}`;
    return {
      traceIndex: step.traceIndex,
      nodeId: clean.text(`${at} node`, step.nodeId),
      action: clean.text(`${at} action`, step.action),
      intent: clean.text(`${at} intent`, step.intent),
      ok: step.ok,
      proves: step.proves.map((id) => clean.text(`${at} criterion`, id)),
      stills: prepared(stillPaths(step.files)),
      atMs: step.atMs,
    };
  });
  const { source, initialAsk } = gate.task;
  const bundle: EvidenceReviewBundle = {
    schema: EVIDENCE_REVIEW_BUNDLE_SCHEMA,
    task: {
      initialAsk: clean.text('the initial ask', initialAsk),
      ...(source
        ? { source: { kind: source.kind, ref: clean.text('the task source', source.ref) } }
        : {}),
    },
    repo: { ...gate.repo, name: clean.repository('the repository name', gate.repo.name) },
    run: {
      // The recorded id when there is one: a renamed run folder is still the same run.
      id: clean.text('the run id', view.flow?.recipeRunId ?? view.run.id),
      recipe: clean.text('the recipe', gate.run.recipe),
      endedAt: view.run.endedAt,
      producer: clean.text('the producer', gate.run.producer),
    },
    criteria,
    story,
    policy: { ...gate.policy },
    redaction: { scrubber: options.scrubber.name, version: options.scrubber.version },
  };
  // A key set to undefined would change nothing a reader sees but differ from the stored bytes.
  if (bundle.repo.prNumber === undefined) delete bundle.repo.prNumber;
  fitBundleBudget(bundle);
  assertEvidenceReviewBundle(bundle);
  return deepFreeze(bundle);
}
