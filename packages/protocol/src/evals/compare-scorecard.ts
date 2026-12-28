// The compare workbench's scorecard: one row per measure, each trial against the baseline.
import {
  evalCompareBaseline,
  type EvalCompareCount,
  type EvalCompareMetrics,
  type EvalCompareSubject,
  type EvalCompareWorkbench,
} from './compare-model.js';

export interface EvalScoreCell {
  text: string;
  /** Signed difference from the baseline; absent when either side cannot be subtracted. */
  delta?: string;
  /** Absent when the measure has no better side, or either trial did not finish. */
  tone?: 'better' | 'worse';
}

export interface EvalScoreRow {
  key: string;
  label: string;
  cells: EvalScoreCell[];
}

export interface EvalScoreSection {
  title: string;
  rows: EvalScoreRow[];
}

type Better = 'less' | 'more' | null;

interface Measure {
  key: string;
  label: string;
  value: (subject: EvalCompareSubject) => number | null;
  format: (value: number) => string;
  /** What the cell says around its number, such as `2 (first review 3)`. */
  text?: (subject: EvalCompareSubject) => string;
  better: Better;
  missing?: string;
  /** Adds the relative change, for amounts. */
  percent?: boolean;
  /** False when trials count this differently, so no difference is shown. */
  comparable?: boolean;
}

const NOT_RECORDED = 'Not recorded';
const whole = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 0 });
const minutes = (value: number) => `${value.toFixed(1)} min`;
const dollars = (value: number) => `$${value.toFixed(4)}`;
const ratio = (value: number) => `${(value * 100).toFixed(1)}%`;

const share = (part: number | null, all: number | null) =>
  part === null || !all ? null : part / all;
const countShare = (count: EvalCompareCount | null) => count && share(count.passed, count.total);
const countText = (count: EvalCompareCount | null) =>
  count ? `${count.passed}/${count.total}` : NOT_RECORDED;

/** Criteria the screen itself has to prove, and how many it did. */
export function evalVisualProof({
  criteria,
}: Pick<EvalCompareSubject, 'criteria'>): EvalCompareCount | null {
  const visual = criteria.filter(
    ({ proofMode }) => proofMode === 'visual' || proofMode === 'mixed',
  );
  if (!visual.length) return null;
  return { passed: visual.filter(({ proof }) => proof === 'proven').length, total: visual.length };
}

const severityOf = (severity: string) => {
  const name = severity.trim().toLowerCase();
  if (name === 'critical') return 'blocker';
  return ['blocker', 'major', 'minor', 'nit'].includes(name) ? name : 'other';
};

/** Findings of one severity in the first and in the last review; null when none was recorded. */
export function evalFindingCounts(
  { reviews }: Pick<EvalCompareSubject, 'reviews'>,
  severity: string,
): { first: number; last: number } | null {
  if (!reviews.length) return null;
  const count = ({ findings }: (typeof reviews)[number]) =>
    findings.filter((finding) => severityOf(finding.severity) === severity).length;
  return { first: count(reviews[0]), last: count(reviews[reviews.length - 1]) };
}

function numeric(measure: Measure, subject: EvalCompareSubject, base: EvalCompareSubject) {
  const { value, format, better, percent } = measure;
  const own = value(subject);
  if (own === null) return { text: measure.missing ?? NOT_RECORDED };
  const cell: EvalScoreCell = { text: measure.text?.(subject) ?? format(own) };
  const other = measure.comparable === false ? null : value(base);
  if (subject.id === base.id || other === null || !subject.settled || !base.settled) return cell;
  const size = format(Math.abs(own - other));
  // A difference smaller than what is shown is none.
  if (size === format(0)) return { ...cell, delta: 'same' };
  const sign = own > other ? '+' : '−';
  const change =
    percent && other > 0 ? ` (${sign}${((Math.abs(own - other) / other) * 100).toFixed(0)}%)` : '';
  cell.delta = `${sign}${size}${change}`;
  if (better && subject.done && base.done)
    cell.tone = own < other === (better === 'less') ? 'better' : 'worse';
  return cell;
}

const metric = (
  key: keyof EvalCompareMetrics,
  label: string,
  format: Measure['format'],
  better: Better,
  options: Pick<Measure, 'missing' | 'percent'> = {},
): Measure => ({
  key,
  label,
  value: ({ metrics }) => metrics[key],
  format,
  better,
  percent: true,
  ...options,
});

const issues = (severity: string, label: string): Measure => ({
  key: `issues-${severity}`,
  label,
  value: (subject) => evalFindingCounts(subject, severity)?.last ?? null,
  text: (subject) => {
    const counts = evalFindingCounts(subject, severity);
    if (!counts) return NOT_RECORDED;
    return subject.reviews.length > 1 ? `${counts.last} (first ${counts.first})` : `${counts.last}`;
  },
  format: whole,
  better: 'less',
});

const QUALITY: Measure[] = [
  {
    key: 'fix-rounds',
    label: 'Fix rounds used',
    value: ({ fixRounds }) => fixRounds?.used ?? null,
    text: ({ fixRounds }) => `${fixRounds?.used}/${fixRounds?.max}`,
    format: whole,
    better: 'less',
    missing: 'None allowed or recorded',
  },
  issues('blocker', 'Blockers'),
  issues('major', 'Major issues'),
  issues('minor', 'Minor issues'),
  issues('nit', 'Nits'),
  issues('other', 'Issues without a known severity'),
  {
    key: 'ui-proof',
    label: 'Direct UI proof',
    value: (subject) => countShare(evalVisualProof(subject)),
    text: (subject) => countText(evalVisualProof(subject)),
    format: ratio,
    better: 'more',
    missing: 'No visual criteria recorded',
  },
  {
    key: 'recipe-steps',
    label: 'Recipe steps passed',
    value: ({ recipeSteps }) => countShare(recipeSteps),
    text: ({ recipeSteps }) => countText(recipeSteps),
    format: ratio,
    better: 'more',
  },
];

const EFFICIENCY: Measure[] = [
  metric('firstMinutes', 'Wall clock to first output', minutes, 'less'),
  metric('totalMinutes', 'Wall clock, total', minutes, 'less'),
  metric('turns', 'Worker turns', whole, 'less'),
  metric('toolCalls', 'Tool calls', whole, 'less'),
  metric('toolErrors', 'Tool errors', whole, 'less'),
  {
    key: 'tool-error-rate',
    label: 'Tool error rate',
    value: ({ metrics }) => share(metrics.toolErrors, metrics.toolCalls),
    format: ratio,
    better: 'less',
  },
  metric('compactions', 'Compactions', whole, 'less'),
  {
    key: 'cache-hit-rate',
    label: 'Cache hit rate',
    value: ({ metrics }) => share(metrics.cacheReadTokens, metrics.totalInputTokens),
    format: ratio,
    better: 'more',
  },
  metric('totalInputTokens', 'Input tokens, cached included', whole, 'less'),
  {
    // Some runners count cache reads inside this number and others beside it, so it is not compared.
    ...metric('inputTokens', 'Input tokens, as the runner counts them', whole, null),
    comparable: false,
  },
  metric('outputTokens', 'Output tokens', whole, 'less'),
  metric('cacheReadTokens', 'Cache read tokens', whole, null),
  metric('cacheWriteTokens', 'Cache write tokens', whole, null),
  metric('reasoningTokens', 'Reasoning tokens', whole, 'less'),
  metric('meteredUsd', 'Metered cost USD', dollars, 'less', { missing: 'Unmetered' }),
  metric('apiValueUsd', 'API-equivalent value USD', dollars, 'less', { missing: 'Not priced' }),
  metric('reviewerUsd', 'Reviewer cost USD', dollars, 'less'),
];

// A bigger patch is not a worse one, so these differences are never coloured.
const FOOTPRINT: Measure[] = (
  [
    ['files', 'Files touched', ({ patch }) => (patch.totals ? patch.files.length : null)],
    ['additions', 'Lines added', ({ patch }) => patch.totals?.additions ?? null],
    ['deletions', 'Lines deleted', ({ patch }) => patch.totals?.deletions ?? null],
    ['code-lines', 'Changed code lines', ({ patch }) => patch.totals?.codeLines ?? null],
    ['test-lines', 'Changed test lines', ({ patch }) => patch.totals?.testLines ?? null],
    ['other-lines', 'Other changed lines', ({ patch }) => patch.totals?.otherLines ?? null],
  ] as const satisfies readonly (readonly [string, string, Measure['value']])[]
).map(([key, label, value]) => ({
  key,
  label,
  value,
  format: whole,
  better: null,
  missing: 'No patch',
}));

type Fact = [
  key: string,
  label: string,
  value: (subject: EvalCompareSubject) => string | null,
  missing?: string,
];

const OUTCOME: Fact[] = [
  ['status', 'Status', ({ status }) => status],
  ['first-verdict', 'First-output review', ({ firstVerdict }) => firstVerdict],
  ['final-verdict', 'Final review', ({ finalVerdict }) => finalVerdict, 'Unjudged'],
  ['vs-merged', 'Vs merged', ({ vsMerged }) => vsMerged, 'Unjudged'],
  ['mergeable', 'Mergeability', ({ mergeable }) => mergeable, 'Not assessed'],
  ['eligibility', 'Blind eligibility', ({ eligibility }) => eligibility],
];

const PROVENANCE: Fact[] = [
  ['runner', 'Runner', ({ runner }) => runner],
  ['harness', 'Harness profile', ({ harness }) => harness],
  ['model', 'Model', ({ model }) => model],
  ['effort', 'Effort', ({ effort }) => effort],
  ['libraries', 'Recipe libraries', ({ libraries }) => libraries],
  ['slot', 'Slot', ({ slot }) => slot],
  ['host', 'Host', ({ host }) => host],
  ['base', 'Base commit', ({ baseSha }) => baseSha],
  ['head', 'Head commit', ({ headSha }) => headSha],
];

export function evalCompareScorecard(data: EvalCompareWorkbench): EvalScoreSection[] {
  const { subjects } = data;
  const base = evalCompareBaseline(data);
  const facts = (rows: Fact[]): EvalScoreRow[] =>
    rows.map(([key, label, value, missing = NOT_RECORDED]) => ({
      key,
      label,
      cells: subjects.map((subject) => ({
        text: value(subject) ?? (subject.kind === 'original' ? 'Reference' : missing),
      })),
    }));
  const measures = (rows: Measure[]): EvalScoreRow[] =>
    rows.map((measure) => ({
      key: measure.key,
      label: measure.label,
      cells: subjects.map((subject) => numeric(measure, subject, base)),
    }));
  const known = measures(QUALITY).filter(
    ({ key }) =>
      key !== 'issues-other' ||
      subjects.some((subject) => (evalFindingCounts(subject, 'other')?.first ?? 0) > 0),
  );
  return [
    { title: 'Outcome and quality', rows: [...facts(OUTCOME), ...known] },
    { title: 'Efficiency and economics', rows: measures(EFFICIENCY) },
    { title: 'Code footprint', rows: measures(FOOTPRINT) },
    { title: 'Configuration and provenance', rows: facts(PROVENANCE) },
  ];
}
