import type { EvalRunDisplay, EvalRunDisplayCarrier } from '../contracts/eval-run-display.js';
import type { EvalBlindTrial } from '../contracts/evals.js';
import type { FlowType, PendingDecision } from '../contracts/runs.js';

export interface DisplayRun extends EvalRunDisplayCarrier {
  ticketOrPr?: string | null;
  summary?: string | null;
  ticketData?: { title?: string | null } | null;
  branch?: string | null;
}

export interface RunDisplayTitle {
  title: string;
  subtitle: string | null;
}

/** Generated ticket of an eval trial: 12 hex digits, so a Jira key like EVAL-123 is not one. */
const EVAL_TRIAL_TICKET = /^EVAL-[0-9A-F]{12}$/;

/** Summary that eval trials stored before they carried the problem's own title. */
const LEGACY_EVAL_REPLAY_SUMMARY =
  /^(?:Dev|Bugfix|QA|Review|PR Complete|Update Branch) eval replay [0-9a-f]{8} for /;

/** The operator-only metadata of an eval trial, from any shape that carries a run. */
export function evalRunDisplay(run: EvalRunDisplayCarrier): EvalRunDisplay | undefined {
  return run.evalDisplay ?? run.engineState?.evalExperiment?.display;
}

/** The parts of a run that tell which kind of eval trial it is. */
export interface EvalTrialRun extends Pick<EvalRunDisplayCarrier, 'evalDisplay'> {
  flowType: FlowType;
  engineState?: {
    evalExperiment?: {
      display?: EvalRunDisplay;
      blind?: Pick<EvalBlindTrial, 'proof' | 'reviewInput'>;
    };
  } | null;
}

/**
 * The trials whose flow only carries them: a review runs as `dev`, a proof as `qa`. Undefined for a
 * trial of its flow's own task. List and family rows leave the blind inputs out, so the display
 * metadata decides there; a blind trial runs as `qa` only when it is a proof.
 */
export function evalTrialKind(run: EvalTrialRun): 'review' | 'proof' | undefined {
  const blind = run.engineState?.evalExperiment?.blind;
  const display = evalRunDisplay(run);
  if (display?.reviewRange || blind?.reviewInput) return 'review';
  return blind?.proof || (display?.blind && run.flowType === 'qa') ? 'proof' : undefined;
}

/** The source's own title, else the task's first line, else the case. */
export function evalSourceTitle(display: EvalRunDisplay, maxLength = 120): string {
  return evalTitleText(display.sourceTitle || display.taskSummary || display.caseLabel, maxLength);
}

export function runDisplayTitle(
  run: DisplayRun,
  maxLength = 120,
  source: 'task' | 'summary' = 'task',
): RunDisplayTitle {
  // A blind trial's own title is its isolation preamble, so the operator reads the source's.
  const display = evalRunDisplay(run);
  if (display)
    return { title: evalSourceTitle(display, maxLength), subtitle: run.ticketOrPr || null };
  return runOwnTitle(run, maxLength, source);
}

/**
 * The title from the run's own text, never an eval trial's source. For anything an agent or model
 * can read: session prompts, watches and stored analytics.
 */
export function runOwnTitle(
  run: Omit<DisplayRun, keyof EvalRunDisplayCarrier>,
  maxLength = 120,
  source: 'task' | 'summary' = 'task',
): RunDisplayTitle {
  const legacyReplay = LEGACY_EVAL_REPLAY_SUMMARY.test(run.summary ?? '');
  // Only eval titles drop the `Task:` label and backticks; other runs keep their authored text.
  const titleText =
    legacyReplay || EVAL_TRIAL_TICKET.test(run.ticketOrPr ?? '') ? evalTitleText : taskTitleText;
  const taskTitle = cleanDisplayText(run.ticketData?.title, maxLength, titleText);
  const summary = cleanDisplayText(run.summary, maxLength, titleText);
  const ticket = cleanDisplayText(run.ticketOrPr, maxLength);
  const branch = cleanDisplayText(run.branch, maxLength);
  const title =
    (source === 'summary' && !(legacyReplay && taskTitle)
      ? (summary ?? ticket ?? branch)
      : (taskTitle ?? summary ?? ticket ?? branch)) ?? 'Untitled run';
  const subtitle = [ticket, branch].find((value) => value && value !== title) ?? null;
  return { title, subtitle };
}

export function decisionDisplayTitle(decision: PendingDecision, maxLength = 120): RunDisplayTitle {
  const payload = decision.payload as Record<string, unknown> | undefined;
  const inputSnapshot = recordField(payload, 'inputSnapshot');
  const ticketData = recordField(inputSnapshot, 'ticketData');
  const taskTitle = cleanDisplayText(ticketData?.title, maxLength);
  const runSummary = cleanDisplayText(decision.runMeta?.summary, maxLength);
  const ticket = cleanDisplayText(decision.runMeta?.ticketOrPr, maxLength);
  const decisionTitle = cleanDisplayText(decision.title, maxLength);
  const title = taskTitle ?? runSummary ?? decisionTitle ?? ticket ?? 'Pending decision';
  const subtitle = [decisionTitle, ticket].find((value) => value && value !== title) ?? null;
  return { title, subtitle };
}

function recordField(
  record: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const value = record?.[key];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Extract a human title without changing the task body. Also handles stored legacy summaries. */
export function taskTitleText(value: string, maxLength = 120): string {
  const htmlHeading = value.trimStart().startsWith('<')
    ? (value.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i) ??
      value.match(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i))
    : null;
  const firstLine = value.trim().split(/\r?\n/)[0] ?? '';
  const markdownHeading = firstLine.match(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/);
  const candidate = htmlHeading?.[1] ?? markdownHeading?.[1] ?? firstLine;
  const text = candidate
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp);|&#(?:x[0-9a-f]+|[0-9]+);/gi, (entity) => {
      const named: Record<string, string> = {
        amp: '&',
        lt: '<',
        gt: '>',
        quot: '\"',
        apos: "'",
        nbsp: ' ',
      };
      if (!entity.startsWith('&#')) return named[entity.slice(1, -1).toLowerCase()];
      const code =
        entity[2].toLowerCase() === 'x'
          ? Number.parseInt(entity.slice(3, -1), 16)
          : Number(entity.slice(2, -1));
      return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
  return truncateTitle(text, maxLength);
}

/**
 * Title of a Markdown eval problem: its first line without the heading marker, a leading `Task:`
 * label or inline backticks. Tags such as `<Button>` are the author's code, so they stay.
 */
export function evalTitleText(value: string, maxLength = 120): string {
  const firstLine = value.trim().split(/\r?\n/)[0] ?? '';
  const heading = firstLine.match(/^#{1,6}(?:\s+(.*?))?(?:\s+#+)?\s*$/);
  const text = (heading ? (heading[1] ?? '') : firstLine)
    .replaceAll('`', '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^task:\s*/i, '');
  return truncateTitle(text, maxLength);
}

function truncateTitle(text: string, maxLength: number): string {
  return text.length > maxLength ? text.slice(0, maxLength - 1).trimEnd() + '…' : text;
}

function cleanDisplayText(
  value: unknown,
  maxLength = 120,
  titleText: typeof taskTitleText = taskTitleText,
): string | null {
  return typeof value === 'string' ? titleText(value, maxLength) || null : null;
}
