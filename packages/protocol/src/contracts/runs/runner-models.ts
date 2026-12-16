/** Default Claude model used when no slot/task/project/user override is set.
 * Changing this value alters defaults across the dispatch wizard and gateway
 * dispatch path — verify all `DEFAULT_CLAUDE_MODEL` callers when touching it. */
export const DEFAULT_CLAUDE_MODEL = 'opus';

/** Claude CLI `--effort` levels. Review admission and native launch share this list. */
export const CLAUDE_CLI_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Default Codex model used when no slot/task/project/user override is set. */
export const DEFAULT_CODEX_MODEL = 'gpt-6.2-sol';

/** Reasoning efforts exposed by the Codex CLI, including max and ultra. */
export const CODEX_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type CodexReasoningEffort = (typeof CODEX_REASONING_EFFORTS)[number];

/** Model capabilities from the Codex CLI catalog. Unknown models keep the legacy levels. */
export function codexReasoningEfforts(model?: string | null): readonly CodexReasoningEffort[] {
  switch (model) {
    case 'gpt-6.2-astra':
    case 'gpt-6.2-sol':
    case 'gpt-6-astra':
    case 'gpt-6.1-sol':
    case 'gpt-6-sol':
    case 'gpt-5.6-sol':
    case 'gpt-5.6-terra':
      return CODEX_REASONING_EFFORTS;
    case 'gpt-6-luna':
    case 'gpt-5.6-luna':
      return ['low', 'medium', 'high', 'xhigh', 'max'];
    default:
      return ['low', 'medium', 'high', 'xhigh'];
  }
}

/** Resolve a requested level; `auto` leaves the transport's default in control. */
export function resolveCodexReasoningEffort(
  effort?: string | null,
  model?: string | null,
): CodexReasoningEffort | undefined {
  const normalized = effort?.trim().toLowerCase();
  if (normalized === 'auto') return undefined;
  const effective = normalized || DEFAULT_CODEX_EFFORT;
  const supported = codexReasoningEfforts(model).find((candidate) => candidate === effective);
  if (!supported)
    throw new Error(`Invalid Codex reasoning effort: ${effort} for ${model ?? 'default model'}`);
  return supported;
}

/** Default Codex reasoning effort when dispatch/launch omits effort. */
export const DEFAULT_CODEX_EFFORT = 'high';

/** Default Cursor Agent model used when no slot/task/project/user override is set. */
export const DEFAULT_CURSOR_MODEL = 'claude-opus-5-5-high';

/** Default Grok model used when no slot/task/project/user override is set. */
export const DEFAULT_GROK_MODEL = 'grok-4.7';

/** Default Grok reasoning effort when dispatch/launch omits effort. */
export const DEFAULT_GROK_EFFORT = 'xhigh';

/** Default PI coding-agent model (LiteLLM DeepSeek V4.1 Flash 1214). */
export const DEFAULT_PI_MODEL = 'litellm/deepseek-v4p1-flash-1214';

/** PI `--thinking` levels. Harness-wide, not Grok-specific; models may clamp. */
export const PI_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

/** Default PI thinking when a dispatch omits effort. */
export const DEFAULT_PI_THINKING = 'high' satisfies PiThinkingLevel;

export function isPiThinkingLevel(value: string): value is PiThinkingLevel {
  return (PI_THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * Compare the dispatched model short-name (e.g. "sonnet") against the actual
 * model reported by the worker's session transcript (e.g. "claude-sonnet-4-6").
 * Returns true if they refer to the same family. Used to detect model drift
 * caused by fast-mode / `/model` sticky config overriding the --model flag.
 */
export function modelsMatch(
  dispatched: string | null | undefined,
  actual: string | null | undefined,
): boolean {
  if (!dispatched || !actual) return true;
  const d = dispatched.toLowerCase();
  const a = actual.toLowerCase();
  if (d === a) return true;
  if (a.includes(d)) return true;
  const aliases: Record<string, string> = {
    sonnet: 'claude-sonnet',
    opus: 'claude-opus',
    haiku: 'claude-haiku',
  };
  const prefix = aliases[d];
  return prefix ? a.startsWith(prefix) : false;
}

/**
 * Tag a comparison-lane sibling with a `<runner>-<safe(model)>` variant so
 * the duplicate-run guard (assertDuplicateRunAllowed in run.ts) sees it as
 * distinct from any existing sibling in the family. The format is shared
 * between the dispatch wizard's submit handler and run-detail's "Re-run
 * alongside" href builder — keeping it in protocol prevents the two from
 * silently drifting apart, which would let the duplicate guard reject runs
 * that were supposed to be valid forks.
 *
 * Returns an empty string when either input is falsy so callers can keep a
 * fallback to URL-prefilled values without crashing on partial state.
 */
export function buildComparisonVariant(
  runner: string | null | undefined,
  model: string | null | undefined,
): string {
  if (!runner || !model) return '';
  const safeModel = model
    .replace(/[^a-zA-Z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  // An all-punct model (e.g. '!!!') sanitizes to '', and `${runner}-` would
  // leave a stray trailing dash that downstream URL/shell consumers don't
  // expect. Returning '' lets callers omit the variant param entirely instead
  // of producing a malformed tag the duplicate-run guard would have to parse.
  if (!safeModel) return '';
  return `${runner}-${safeModel}`;
}

/**
 * Pick the next free comparison-lane variant tag for a (runner, model) pair
 * within a family. Returns `buildComparisonVariant(runner, model)` when no
 * sibling already uses that tag; otherwise appends `-v2`, `-v3`, … until a
 * free slot is found. Used by the dispatch wizard's same-runner+same-model
 * comparison flow (e.g. operator edited templates and wants to re-run with
 * the same model) so the duplicate-run guard at run.ts:assertDuplicateRunAllowed
 * accepts the new sibling.
 */
export function nextFreeComparisonVariant(
  familyRuns: ReadonlyArray<{ variant?: string | null }>,
  runner: string | null | undefined,
  model: string | null | undefined,
): string {
  const base = buildComparisonVariant(runner, model);
  if (!base) return '';
  const taken = new Set<string>();
  for (const run of familyRuns) {
    const v = run.variant ?? '';
    if (v) taken.add(v);
  }
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}-v${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  // Practically unreachable — 998 same-runner+same-model siblings of one ticket
  // would be a runaway. Return '' so callers (the dispatch wizard) treat it as "no
  // free variant" via isVariantInputBlocked instead of crashing the Lit render tick.
  return '';
}
