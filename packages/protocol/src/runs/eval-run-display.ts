// Operator-only display of an eval trial: built by the gateway, rendered by both apps.
import type { EvalRecipeLibraryRecord } from '../contracts/eval-recipe-libraries.js';
import type { EvalRunDisplay, EvalRunDisplayCarrier } from '../contracts/eval-run-display.js';
import type { EvalBlindTrial, EvalCase, EvalPackageSource } from '../contracts/evals.js';
import type { FamilyObservabilityRunSummary } from '../contracts/family.js';

import { evalReferenceView } from './eval-run-provenance.js';
import { isEvalRun } from './eval-runs.js';
import { evalRunDisplay, evalSourceTitle, evalTitleText } from './run-title.js';

const SUMMARY_MAX_CHARS = 200;

/** The sentence that opens the isolation rules of a blind eval brief. */
export const BLIND_EVAL_ISOLATION_OPENING = /^This run is an isolated blind eval task\b/i;

/** Lines of a problem statement that set the trial's rules instead of naming its task. */
const BOILERPLATE_LINES = [
  BLIND_EVAL_ISOLATION_OPENING,
  /^Work only in the assigned checkout\b/i,
  /^Use \w+_LIBRARIES=/,
  /^Blind eval isolation$/i,
];
/** A Markdown heading that only names a section. */
const SECTION_HEADING =
  /^#{1,6}\s*\W*(?:description|summary|goal|overview|context|background|task|problem(?: statement)?)\W*$/i;

/** The first line of the problem that says what to do. */
export function evalTaskSummary(problem: string | undefined): string {
  for (const line of (problem ?? '').split(/\r?\n/)) {
    if (SECTION_HEADING.test(line.trim())) continue;
    const text = evalTitleText(line, SUMMARY_MAX_CHARS);
    if (text && !BOILERPLATE_LINES.some((pattern) => pattern.test(text))) return text;
  }
  return '';
}

const TICKET_KEY = /(?<![A-Za-z0-9-])([A-Z][A-Z0-9]{1,9})-(\d{1,7})(?![A-Za-z0-9])/g;
/** Branches often hold the key in lowercase, first in a path segment or after its change type. */
const BRANCH_TICKET_KEY = /(?:^|\/)(?:[a-z]+-)?([a-z][a-z0-9]{1,9})-(\d{3,7})(?=$|[-_/])/gi;
/** Standards, versions and branch words that have the shape of a ticket key. */
const NOT_A_PROJECT = new Set(
  (
    'AC AES BIP CAIP CVE CWE EIP ERC EVAL GPT HIP ISO RFC SHA SIP SLIP TLS UTF ' +
    'BACKPORT BUG CHORE FEAT FIX GH HOTFIX ISSUE PORT PR PULL RELEASE REVERT TICKET'
  ).split(' '),
);

function ticketKey(text: string | undefined, pattern: RegExp): string | undefined {
  for (const [, project, number] of text?.matchAll(pattern) ?? [])
    if (!NOT_A_PROJECT.has(project.toUpperCase())) return `${project.toUpperCase()}-${number}`;
  return undefined;
}

function sourceTicketKey({ source, caseId, label }: EvalDisplayCase): string | undefined {
  const { title, headRef } =
    source.kind === 'merged-pr' ? source : { title: undefined, headRef: undefined };
  return (
    ticketKey(title, TICKET_KEY) ??
    ticketKey(headRef, TICKET_KEY) ??
    ticketKey(headRef, BRANCH_TICKET_KEY) ??
    ticketKey(label, TICKET_KEY) ??
    ticketKey(caseId, TICKET_KEY)
  );
}

function sourceFields(source: EvalPackageSource): Partial<EvalRunDisplay> {
  if (source.kind === 'git-ref') return source.repository ? { sourceRepo: source.repository } : {};
  if (source.kind !== 'merged-pr') return {};
  const { title, link } = evalReferenceView(source);
  return {
    sourceRepo: source.repo,
    sourcePrNumber: source.prNumber,
    ...(title ? { sourceTitle: title } : {}),
    ...(link?.kind === 'url' ? { sourceUrl: link.url } : {}),
  };
}

type EvalDisplayCase = Pick<
  EvalCase,
  'caseId' | 'label' | 'problemStatement' | 'source' | 'reviewInput'
>;

/** The display metadata of one trial, from its experiment's case and its own choices. */
export function buildEvalRunDisplay(
  evalCase: EvalDisplayCase,
  trial: EvalRecipeLibraryRecord & {
    label?: string;
    blind?: Pick<EvalBlindTrial, 'exposed'>;
  },
): EvalRunDisplay {
  const { source, reviewInput } = evalCase;
  const reference = evalReferenceView(source).label;
  const jiraKey = sourceTicketKey(evalCase);
  const trialLabel = trial.label?.trim();
  // Read back from stored records, whose selection nothing has validated.
  const requested: unknown = trial.recipeLibraries?.requested;
  const armLibraries = Array.isArray(requested) ? requested : [];
  return {
    caseId: evalCase.caseId,
    caseLabel: source.kind === 'merged-pr' ? reference : evalCase.label?.trim() || reference,
    sourceKind: source.kind,
    ...sourceFields(source),
    ...(jiraKey ? { jiraKey } : {}),
    ...(reviewInput
      ? {
          reviewRange: {
            baseCommit: reviewInput.source.baseSha,
            headCommit: reviewInput.source.headSha,
          },
        }
      : {}),
    ...(trialLabel ? { trialLabel } : {}),
    armLibraries: armLibraries.filter((name): name is string => typeof name === 'string'),
    ...(Array.isArray(requested) && requested.length === 0 ? { noRecipes: true as const } : {}),
    blind: Boolean(trial.blind && !trial.blind.exposed),
    taskSummary: evalTaskSummary(evalCase.problemStatement),
  };
}

/** What eval cards and headers show, so both apps word one run the same way. */
export interface EvalRunIdentityView {
  title: string;
  /** Null when it only repeats the title. */
  taskSummary: string | null;
  caseLabel: string;
  sourceUrl: string | null;
  jiraKey: string | null;
  /** `Review 1a2b3c4..5d6e7f8`; null when the trial does not review a change. */
  reviewRange: string | null;
  trialLabel: string | null;
  blind: boolean;
  /** `core + assets`, or `No recipes`; null when the trial made no selection. */
  arm: string | null;
  /** The run's own generated ticket. */
  opaqueId: string;
}

const comparable = (text: string) => text.replace(/^\w+(?:\([^)]*\))?!?:\s*/, '').toLowerCase();

const evalArmLabel = ({ armLibraries, noRecipes }: EvalRunDisplay): string | null =>
  noRecipes ? 'No recipes' : armLibraries.join(' + ') || null;

const evalReviewRangeLabel = ({ reviewRange }: EvalRunDisplay): string | null =>
  reviewRange
    ? `Review ${reviewRange.baseCommit.slice(0, 7)}..${reviewRange.headCommit.slice(0, 7)}`
    : null;

/** Null for a run without display metadata: its surfaces stay as they are. */
export function evalRunIdentityView(
  run: EvalRunDisplayCarrier & { ticketOrPr: string },
): EvalRunIdentityView | null {
  const display = evalRunDisplay(run);
  if (!display) return null;
  const title = evalSourceTitle(display, SUMMARY_MAX_CHARS);
  const { taskSummary } = display;
  return {
    title,
    taskSummary: taskSummary && comparable(taskSummary) !== comparable(title) ? taskSummary : null,
    caseLabel: display.caseLabel,
    sourceUrl: display.sourceUrl ?? null,
    jiraKey: display.jiraKey ?? null,
    reviewRange: evalReviewRangeLabel(display),
    trialLabel: display.trialLabel ?? null,
    blind: display.blind,
    arm: evalArmLabel(display),
    opaqueId: run.ticketOrPr,
  };
}

/**
 * A family of eval trials reads as its newest named trial's source. Null for any other family, one
 * with a production run among its trials included: that family keeps its own work item.
 */
export function evalFamilyIdentityView(
  runs: readonly (EvalRunDisplayCarrier &
    Pick<FamilyObservabilityRunSummary, 'createdAt' | 'lane' | 'ticketOrPr'>)[],
): EvalRunIdentityView | null {
  const named = runs.filter((run) => evalRunDisplay(run));
  if (named.length === 0 || !runs.every(isEvalRun)) return null;
  return evalRunIdentityView(
    named.reduce((newest, run) => (run.createdAt > newest.createdAt ? run : newest)),
  );
}

/** Text a run search also matches for an eval run; empty for every other run. */
export function evalRunSearchTerms(run: EvalRunDisplayCarrier): string[] {
  const display = evalRunDisplay(run);
  if (!display) return [];
  return [
    display.caseLabel,
    display.caseId,
    display.sourceTitle,
    display.taskSummary,
    display.jiraKey,
    display.reviewRange?.baseCommit,
    display.reviewRange?.headCommit,
    display.trialLabel,
    ...display.armLibraries,
    evalArmLabel(display),
  ].filter((term): term is string => Boolean(term));
}
