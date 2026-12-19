export type QuickAskContext =
  | 'copilot'
  | 'session'
  | 'terminal'
  | 'run'
  | 'slot'
  | 'decision'
  | 'pr'
  | 'fleet'
  | 'drops'
  | 'global';

export const QUICK_ASK_CONTEXTS: readonly QuickAskContext[] = [
  'copilot',
  'session',
  'terminal',
  'run',
  'slot',
  'decision',
  'pr',
  'fleet',
  'drops',
  'global',
];

const QUICK_ASK_CONTEXT_SET: ReadonlySet<string> = new Set<string>(QUICK_ASK_CONTEXTS);

export interface QuickAskPreset {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly contexts: readonly QuickAskContext[];
  readonly builtIn?: boolean;
}

export interface QuickAskBuiltInEdit {
  readonly label: string;
  readonly prompt: string;
  readonly contexts?: readonly QuickAskContext[];
}

export interface QuickAskConfig {
  readonly hiddenBuiltInIds: readonly string[];
  readonly editedBuiltIns: Readonly<Record<string, QuickAskBuiltInEdit>>;
  readonly customPresets: readonly QuickAskPreset[];
}

export interface ResolvedQuickAsk {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly contexts: readonly QuickAskContext[];
  readonly builtIn: boolean;
}

export interface ListedQuickAskPreset extends ResolvedQuickAsk {
  readonly hidden: boolean;
  readonly edited: boolean;
}

export interface ResolveQuickAsksOptions {
  readonly includeGlobal?: boolean;
  readonly limit?: number;
}

export interface AddCustomQuickAskInput {
  readonly id?: string;
  readonly label: string;
  readonly prompt: string;
  readonly contexts: readonly QuickAskContext[];
}

export interface UpdateQuickAskPresetPatch {
  readonly label: string;
  readonly prompt: string;
  readonly contexts?: readonly QuickAskContext[];
}

export const QUICK_ASK_MAX_LABEL_LENGTH = 80;
export const QUICK_ASK_MAX_PROMPT_LENGTH = 2000;
export const QUICK_ASK_MAX_CUSTOM_PRESETS = 100;

export const DEFAULT_QUICK_ASK_PRESETS: readonly QuickAskPreset[] = [
  // Co-Pilot & Fleet
  {
    id: 'copilot-blocked',
    label: "What's blocked?",
    prompt:
      'Inspect the fleet and active runs, and summarize anything blocked, failing, or waiting on input.',
    contexts: ['copilot', 'fleet'],
    builtIn: true,
  },
  {
    id: 'copilot-active-runs',
    label: 'Summarize active runs',
    prompt: 'Give a concise progress summary of the currently active runs and their latest steps.',
    contexts: ['copilot', 'fleet'],
    builtIn: true,
  },
  {
    id: 'copilot-needs-review',
    label: 'What needs my review?',
    prompt: 'List pending decisions, PRs awaiting review, and runs waiting for operator sign-off.',
    contexts: ['copilot'],
    builtIn: true,
  },
  {
    id: 'fleet-health',
    label: 'Check fleet health',
    prompt:
      'Inspect node connectivity, unhealthy slots, machine pressure, and idle capacity ready for new work.',
    contexts: ['copilot', 'fleet'],
    builtIn: true,
  },

  // Native Sessions
  {
    id: 'session-progress',
    label: 'Summarize progress',
    prompt: 'Summarize what you have completed so far, files changed, and what remains.',
    contexts: ['session'],
    builtIn: true,
  },
  {
    id: 'session-blocking',
    label: "What's blocking you?",
    prompt: 'Report any blockers, failing checks, or open questions so I can unblock you.',
    contexts: ['session'],
    builtIn: true,
  },
  {
    id: 'session-verify',
    label: 'Run verification & tests',
    prompt: 'Run the relevant typecheck, lint, and tests now and report exact pass/fail results.',
    contexts: ['session'],
    builtIn: true,
  },
  {
    id: 'session-review',
    label: 'Review before commit',
    prompt: 'Review the current diff for bugs, edge cases, and regressions before committing.',
    contexts: ['session'],
    builtIn: true,
  },

  // Terminal Workers
  {
    id: 'terminal-status',
    label: 'Summarize status',
    prompt: 'Summarize your current status, recent work, and next step.',
    contexts: ['terminal'],
    builtIn: true,
  },
  {
    id: 'terminal-error',
    label: 'Diagnose last error',
    prompt: 'Diagnose the last error or test failure and explain the root cause and fix.',
    contexts: ['terminal'],
    builtIn: true,
  },
  {
    id: 'terminal-verify',
    label: 'Continue & verify',
    prompt: 'Continue with the next step and run verification checks once ready.',
    contexts: ['terminal'],
    builtIn: true,
  },
  {
    id: 'terminal-handover',
    label: 'Write handover',
    prompt:
      'Write a concise handover summarizing progress, modified files, verification status, and remaining steps.',
    contexts: ['terminal'],
    builtIn: true,
  },

  // Run
  {
    id: 'run-status',
    label: 'Summarize status',
    prompt: 'Summarize the current status, completed steps, and latest output for this run.',
    contexts: ['run'],
    builtIn: true,
  },
  {
    id: 'run-stalled',
    label: 'Why is this stalled?',
    prompt:
      'Inspect this run for failures, blockers, or pending gates and recommend the safest next action.',
    contexts: ['run'],
    builtIn: true,
  },
  {
    id: 'run-diff-risks',
    label: 'Review diff & risks',
    prompt: 'Review the diff and evidence for this run and highlight any risks or missing checks.',
    contexts: ['run'],
    builtIn: true,
  },

  // Slot
  {
    id: 'slot-health',
    label: 'Check slot health',
    prompt: 'Review slot health probes, branch status, and confirm whether this slot is ready.',
    contexts: ['slot'],
    builtIn: true,
  },
  {
    id: 'slot-inspect',
    label: 'Inspect current work',
    prompt: 'Summarize this slot status, branch, active run, and recent worker activity.',
    contexts: ['slot'],
    builtIn: true,
  },
  {
    id: 'slot-blocked',
    label: 'Why is this blocked?',
    prompt:
      'Inspect this slot for failing checks, blockers, or stuck work and suggest remediation.',
    contexts: ['slot'],
    builtIn: true,
  },

  // Decision
  {
    id: 'decision-risk',
    label: 'Review risk & recommend',
    prompt:
      'Review the pending decision gate and its evidence, assess risk, and recommend the safest action (read-only advice).',
    contexts: ['decision'],
    builtIn: true,
  },
  {
    id: 'decision-proof',
    label: 'Summarize proof & gaps',
    prompt:
      'Summarize the proof attached to this decision and call out any edge cases or missing verification.',
    contexts: ['decision'],
    builtIn: true,
  },

  // Pull Requests
  {
    id: 'pr-ci-blockers',
    label: 'Check CI & blockers',
    prompt:
      'Check open pull requests for failing CI, merge conflicts, or blockers preventing merge.',
    contexts: ['pr'],
    builtIn: true,
  },
  {
    id: 'pr-threads',
    label: 'Summarize review threads',
    prompt: 'Summarize open review threads and feedback on this PR and suggest next fixes.',
    contexts: ['pr'],
    builtIn: true,
  },

  // Drops
  {
    id: 'drops-explain',
    label: 'Explain this drop',
    prompt: 'Explain the current shared drop or live board and what it shows.',
    contexts: ['drops'],
    builtIn: true,
  },
  {
    id: 'drops-takeaways',
    label: 'Summarize key takeaways',
    prompt: 'Summarize the key takeaways, decisions, and action items from this drop.',
    contexts: ['drops'],
    builtIn: true,
  },
];

const BUILT_IN_BY_ID: ReadonlyMap<string, QuickAskPreset> = new Map(
  DEFAULT_QUICK_ASK_PRESETS.map((preset) => [preset.id, preset]),
);

export function isQuickAskContext(value: unknown): value is QuickAskContext {
  return typeof value === 'string' && QUICK_ASK_CONTEXT_SET.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeLabel(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function sanitizeText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
}

/**
 * Normalize a Quick Ask prompt for single-line terminal delivery so multiline prompts
 * never split into separate shell/TUI submissions on raw LF bytes.
 */
export function formatTerminalQuickAskPrompt(prompt: string): string {
  return prompt
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeId(value: unknown): string {
  if (typeof value !== 'string') return '';
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return normalized;
}

function sanitizeContexts(raw: unknown): QuickAskContext[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<QuickAskContext>();
  const result: QuickAskContext[] = [];
  for (const item of raw) {
    if (isQuickAskContext(item) && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function sameContexts(a: readonly QuickAskContext[], b: readonly QuickAskContext[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

export function defaultQuickAskConfig(): QuickAskConfig {
  return {
    hiddenBuiltInIds: [],
    editedBuiltIns: {},
    customPresets: [],
  };
}

export function resetQuickAskConfig(): QuickAskConfig {
  return defaultQuickAskConfig();
}

export function sanitizeQuickAskConfig(raw: unknown): QuickAskConfig {
  if (!isRecord(raw)) {
    return defaultQuickAskConfig();
  }

  const hiddenBuiltInIds: string[] = [];
  const hiddenSeen = new Set<string>();
  if (Array.isArray(raw.hiddenBuiltInIds)) {
    for (const item of raw.hiddenBuiltInIds) {
      if (typeof item === 'string' && BUILT_IN_BY_ID.has(item) && !hiddenSeen.has(item)) {
        hiddenSeen.add(item);
        hiddenBuiltInIds.push(item);
      }
    }
  }

  const editedBuiltIns: Record<string, QuickAskBuiltInEdit> = {};
  if (isRecord(raw.editedBuiltIns)) {
    for (const [id, entry] of Object.entries(raw.editedBuiltIns)) {
      const builtIn = BUILT_IN_BY_ID.get(id);
      if (!builtIn || !isRecord(entry)) continue;
      const label = sanitizeLabel(entry.label, QUICK_ASK_MAX_LABEL_LENGTH);
      const prompt = sanitizeText(entry.prompt, QUICK_ASK_MAX_PROMPT_LENGTH);
      if (!label || !prompt) continue;
      const contexts = entry.contexts !== undefined ? sanitizeContexts(entry.contexts) : undefined;
      const resolvedContexts = contexts && contexts.length > 0 ? contexts : builtIn.contexts;
      if (
        label === builtIn.label &&
        prompt === builtIn.prompt &&
        sameContexts(resolvedContexts, builtIn.contexts)
      ) {
        continue;
      }
      editedBuiltIns[id] = {
        label,
        prompt,
        ...(contexts && contexts.length > 0 && !sameContexts(contexts, builtIn.contexts)
          ? { contexts }
          : {}),
      };
    }
  }

  const customPresets: QuickAskPreset[] = [];
  const usedCustomIds = new Set<string>();
  if (Array.isArray(raw.customPresets)) {
    for (const entry of raw.customPresets) {
      if (customPresets.length >= QUICK_ASK_MAX_CUSTOM_PRESETS) break;
      if (!isRecord(entry)) continue;
      const id = sanitizeId(entry.id);
      const label = sanitizeLabel(entry.label, QUICK_ASK_MAX_LABEL_LENGTH);
      const prompt = sanitizeText(entry.prompt, QUICK_ASK_MAX_PROMPT_LENGTH);
      const contexts = sanitizeContexts(entry.contexts);
      if (!id || !label || !prompt || contexts.length === 0) continue;
      if (BUILT_IN_BY_ID.has(id) || usedCustomIds.has(id)) continue;
      usedCustomIds.add(id);
      customPresets.push({
        id,
        label,
        prompt,
        contexts,
        builtIn: false,
      });
    }
  }

  return {
    hiddenBuiltInIds,
    editedBuiltIns,
    customPresets,
  };
}

export function hasQuickAskCustomizations(config?: QuickAskConfig | null): boolean {
  const safe = sanitizeQuickAskConfig(config);
  return (
    safe.hiddenBuiltInIds.length > 0 ||
    Object.keys(safe.editedBuiltIns).length > 0 ||
    safe.customPresets.length > 0
  );
}

export function listAllQuickAskPresets(config?: QuickAskConfig | null): ListedQuickAskPreset[] {
  const safe = sanitizeQuickAskConfig(config);
  const hiddenSet = new Set(safe.hiddenBuiltInIds);

  const builtIns: ListedQuickAskPreset[] = DEFAULT_QUICK_ASK_PRESETS.map((preset) => {
    const edit = safe.editedBuiltIns[preset.id];
    const contexts = edit?.contexts?.length ? edit.contexts : preset.contexts;
    return {
      id: preset.id,
      label: edit ? edit.label : preset.label,
      prompt: edit ? edit.prompt : preset.prompt,
      contexts,
      builtIn: true,
      hidden: hiddenSet.has(preset.id),
      edited: Boolean(edit),
    };
  });

  const customs: ListedQuickAskPreset[] = safe.customPresets.map((preset) => ({
    id: preset.id,
    label: preset.label,
    prompt: preset.prompt,
    contexts: preset.contexts,
    builtIn: false,
    hidden: false,
    edited: false,
  }));

  return [...builtIns, ...customs];
}

export function resolveQuickAsksForContext(
  context: QuickAskContext,
  config?: QuickAskConfig | null,
  options: ResolveQuickAsksOptions = {},
): ResolvedQuickAsk[] {
  const includeGlobal = options.includeGlobal ?? true;
  const all = listAllQuickAskPresets(config);
  const directMatches: ResolvedQuickAsk[] = [];
  const globalMatches: ResolvedQuickAsk[] = [];

  for (const preset of all) {
    if (preset.hidden) continue;
    const item: ResolvedQuickAsk = {
      id: preset.id,
      label: preset.label,
      prompt: preset.prompt,
      contexts: preset.contexts,
      builtIn: preset.builtIn,
    };
    if (preset.contexts.includes(context)) {
      directMatches.push(item);
    } else if (includeGlobal && context !== 'global' && preset.contexts.includes('global')) {
      globalMatches.push(item);
    }
  }

  const combined = [...directMatches, ...globalMatches];
  if (typeof options.limit === 'number' && Number.isFinite(options.limit)) {
    const limit = Math.max(0, Math.floor(options.limit));
    return combined.slice(0, limit);
  }
  return combined;
}

export function createCustomQuickAskId(label: string, existingIds: ReadonlySet<string>): string {
  const baseSlug = sanitizeId(label) || 'ask';
  const prefix = `custom-${baseSlug}`.slice(0, 56).replace(/-+$/, '');
  if (!existingIds.has(prefix) && !BUILT_IN_BY_ID.has(prefix)) {
    return prefix;
  }
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${prefix}-${suffix}`;
    if (!existingIds.has(candidate) && !BUILT_IN_BY_ID.has(candidate)) {
      return candidate;
    }
  }
  return `custom-${Date.now()}`;
}

export function addCustomQuickAsk(
  config: QuickAskConfig,
  input: AddCustomQuickAskInput,
): QuickAskConfig {
  const safe = sanitizeQuickAskConfig(config);
  const label = sanitizeLabel(input.label, QUICK_ASK_MAX_LABEL_LENGTH);
  const prompt = sanitizeText(input.prompt, QUICK_ASK_MAX_PROMPT_LENGTH);
  const contexts = sanitizeContexts(input.contexts);
  if (!label || !prompt || contexts.length === 0) {
    return safe;
  }
  if (safe.customPresets.length >= QUICK_ASK_MAX_CUSTOM_PRESETS) {
    return safe;
  }

  const existingIds = new Set(safe.customPresets.map((preset) => preset.id));
  const requestedId = sanitizeId(input.id);
  const id =
    requestedId && !BUILT_IN_BY_ID.has(requestedId) && !existingIds.has(requestedId)
      ? requestedId
      : createCustomQuickAskId(label, existingIds);

  return {
    ...safe,
    customPresets: [
      ...safe.customPresets,
      {
        id,
        label,
        prompt,
        contexts,
        builtIn: false,
      },
    ],
  };
}

export function updateQuickAskPreset(
  config: QuickAskConfig,
  id: string,
  patch: UpdateQuickAskPresetPatch,
): QuickAskConfig {
  const safe = sanitizeQuickAskConfig(config);
  const label = sanitizeLabel(patch.label, QUICK_ASK_MAX_LABEL_LENGTH);
  const prompt = sanitizeText(patch.prompt, QUICK_ASK_MAX_PROMPT_LENGTH);
  if (!label || !prompt) {
    return safe;
  }

  const builtIn = BUILT_IN_BY_ID.get(id);
  if (builtIn) {
    const nextContexts =
      patch.contexts !== undefined ? sanitizeContexts(patch.contexts) : undefined;
    const effectiveContexts =
      nextContexts && nextContexts.length > 0 ? nextContexts : builtIn.contexts;
    const nextEdited = { ...safe.editedBuiltIns };
    if (
      label === builtIn.label &&
      prompt === builtIn.prompt &&
      sameContexts(effectiveContexts, builtIn.contexts)
    ) {
      delete nextEdited[id];
    } else {
      nextEdited[id] = {
        label,
        prompt,
        ...(nextContexts && nextContexts.length > 0 && !sameContexts(nextContexts, builtIn.contexts)
          ? { contexts: nextContexts }
          : {}),
      };
    }
    return {
      ...safe,
      editedBuiltIns: nextEdited,
    };
  }

  const index = safe.customPresets.findIndex((preset) => preset.id === id);
  if (index === -1) {
    return safe;
  }
  const existing = safe.customPresets[index];
  const nextContexts =
    patch.contexts !== undefined ? sanitizeContexts(patch.contexts) : existing.contexts;
  if (nextContexts.length === 0) {
    return safe;
  }

  const updatedCustom = [...safe.customPresets];
  updatedCustom[index] = {
    ...existing,
    label,
    prompt,
    contexts: nextContexts,
    builtIn: false,
  };
  return {
    ...safe,
    customPresets: updatedCustom,
  };
}

export function toggleBuiltInQuickAskHidden(
  config: QuickAskConfig,
  id: string,
  hidden?: boolean,
): QuickAskConfig {
  const safe = sanitizeQuickAskConfig(config);
  if (!BUILT_IN_BY_ID.has(id)) {
    return safe;
  }
  const currentlyHidden = safe.hiddenBuiltInIds.includes(id);
  const nextHidden = hidden ?? !currentlyHidden;
  if (nextHidden === currentlyHidden) {
    return safe;
  }
  return {
    ...safe,
    hiddenBuiltInIds: nextHidden
      ? [...safe.hiddenBuiltInIds, id]
      : safe.hiddenBuiltInIds.filter((item) => item !== id),
  };
}

export function restoreBuiltInQuickAsk(config: QuickAskConfig, id: string): QuickAskConfig {
  const safe = sanitizeQuickAskConfig(config);
  if (!BUILT_IN_BY_ID.has(id) || !(id in safe.editedBuiltIns)) {
    return safe;
  }
  const nextEdited = { ...safe.editedBuiltIns };
  delete nextEdited[id];
  return {
    ...safe,
    editedBuiltIns: nextEdited,
  };
}

export function deleteCustomQuickAsk(config: QuickAskConfig, id: string): QuickAskConfig {
  const safe = sanitizeQuickAskConfig(config);
  if (!safe.customPresets.some((preset) => preset.id === id)) {
    return safe;
  }
  return {
    ...safe,
    customPresets: safe.customPresets.filter((preset) => preset.id !== id),
  };
}
