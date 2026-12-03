import { normalizeRunner } from './runner-ids.js';

/** Truthful runtime capabilities exposed by a runner/harness configuration. */
export interface HarnessCapabilities {
  subagents: boolean;
  planMode: boolean;
  compactionGuard: boolean;
  structuredTools: boolean;
  mcp: boolean;
  nativeChat: boolean;
}

/** Deterministic snapshot of the harness identity and capabilities used for a run or eval. */
export interface HarnessProfile {
  id: string;
  runner: string;
  label: string;
  description?: string;
  extensionVersion?: string;
  capabilities: HarnessCapabilities;
}

export const PI_STOCK_HARNESS_PROFILE_ID = 'pi-stock' as const;
export const PI_FARMSLOT_V1_HARNESS_PROFILE_ID = 'pi-farmslot-v1' as const;

export const BUILT_IN_HARNESS_PROFILES: readonly HarnessProfile[] = [
  {
    id: 'claude-official',
    runner: 'claude',
    label: 'Claude Code',
    description: 'Official Claude Code CLI with subagents, plan mode, compaction guard, and MCP.',
    capabilities: {
      subagents: true,
      planMode: true,
      compactionGuard: true,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  },
  {
    id: 'claude-acp',
    runner: 'claude-acp',
    label: 'Claude ACP',
    description: 'Claude Code over Agent Client Protocol (native structured transport).',
    capabilities: {
      subagents: true,
      planMode: true,
      compactionGuard: true,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  },
  {
    id: 'codex-official',
    runner: 'codex',
    label: 'Codex CLI',
    description: 'Official Codex CLI with subagents, plan mode, compaction guard, and MCP.',
    capabilities: {
      subagents: true,
      planMode: true,
      compactionGuard: true,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  },
  {
    id: 'cursor-official',
    runner: 'cursor',
    label: 'Cursor Agent',
    description: 'Cursor Agent CLI with subagents, plan mode, structured tools, and MCP.',
    capabilities: {
      subagents: true,
      planMode: true,
      compactionGuard: false,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  },
  {
    id: 'grok-official',
    runner: 'grok',
    label: 'Grok',
    description: 'Grok Build CLI with structured tools and MCP.',
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: false,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  },
  {
    id: PI_STOCK_HARNESS_PROFILE_ID,
    runner: 'pi',
    label: 'Pi (Stock)',
    description: 'Stock Pi CLI without @farmslot/pi-extension hooks or tools.',
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: false,
      structuredTools: true,
      mcp: false,
      nativeChat: true,
    },
  },
  {
    id: PI_FARMSLOT_V1_HARNESS_PROFILE_ID,
    runner: 'pi',
    label: 'Pi (Farmslot v1)',
    description:
      'Pi with @farmslot/pi-extension: compaction task-anchor hook, structured farmslot_mark and farmslot_task_status tools, and opt-in confined explore-guard (subagent off by default).',
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: true,
      structuredTools: true,
      mcp: false,
      nativeChat: true,
    },
  },
  {
    id: 'opencode-official',
    runner: 'opencode',
    label: 'OpenCode',
    description: 'OpenCode CLI with subagents, compaction guard, structured tools, and MCP.',
    capabilities: {
      subagents: true,
      planMode: false,
      compactionGuard: true,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  },
  {
    id: 'antigravity-official',
    runner: 'antigravity',
    label: 'Antigravity',
    description: 'Antigravity ACP runner with subagents, plan mode, compaction guard, and MCP.',
    capabilities: {
      subagents: true,
      planMode: true,
      compactionGuard: true,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  },
  {
    id: 'scripted',
    runner: 'scripted',
    label: 'Scripted',
    description: 'Deterministic scripted runner for tests and project-owned commands.',
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: false,
      structuredTools: false,
      mcp: false,
      nativeChat: false,
    },
  },
  {
    id: 'none',
    runner: 'none',
    label: 'None',
    description: 'No runner process launched.',
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: false,
      structuredTools: false,
      mcp: false,
      nativeChat: false,
    },
  },
];

const HARNESS_PROFILE_ALIASES: Readonly<Record<string, string>> = {
  '@farmslot/pi-extension': PI_FARMSLOT_V1_HARNESS_PROFILE_ID,
};

function cloneBuiltInHarnessProfile(profile: HarnessProfile): HarnessProfile {
  return {
    id: profile.id,
    runner: profile.runner,
    label: profile.label,
    ...(profile.description !== undefined ? { description: profile.description } : {}),
    ...(profile.extensionVersion !== undefined
      ? { extensionVersion: profile.extensionVersion }
      : {}),
    capabilities: { ...profile.capabilities },
  };
}

export function normalizeHarnessProfileId(id: string | null | undefined): string | undefined {
  const trimmed = id?.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  return HARNESS_PROFILE_ALIASES[lower] ?? lower;
}

export function isPiFarmslotHarnessProfileId(id: string | null | undefined): boolean {
  return normalizeHarnessProfileId(id) === PI_FARMSLOT_V1_HARNESS_PROFILE_ID;
}

export function findBuiltInHarnessProfile(
  id: string | null | undefined,
): HarnessProfile | undefined {
  const normalized = normalizeHarnessProfileId(id);
  if (!normalized) return undefined;
  const found = BUILT_IN_HARNESS_PROFILES.find((profile) => profile.id === normalized);
  return found ? cloneBuiltInHarnessProfile(found) : undefined;
}

export function builtInHarnessProfilesForRunner(runner: string): HarnessProfile[] {
  const normalized = normalizeRunner(runner);
  return BUILT_IN_HARNESS_PROFILES.filter((profile) => profile.runner === normalized).map(
    cloneBuiltInHarnessProfile,
  );
}

export interface HarnessCapabilityChip {
  key: string;
  label: string;
  supported: boolean;
}

export interface ResolvedEvalHarnessIdentity {
  id: string;
  label: string;
  inferred: boolean;
}

const LEGACY_RUNNER_HARNESS_IDS: Readonly<Record<string, { id: string; label: string }>> = {
  claude: { id: 'claude-official', label: 'Claude Code' },
  'claude-acp': { id: 'claude-acp', label: 'Claude ACP' },
  codex: { id: 'codex-official', label: 'Codex CLI' },
  antigravity: { id: 'antigravity-official', label: 'Antigravity' },
  cursor: { id: 'cursor-official', label: 'Cursor Agent' },
  opencode: { id: 'opencode-official', label: 'OpenCode' },
  pi: { id: 'pi-stock', label: 'Pi (Stock)' },
  grok: { id: 'grok-official', label: 'Grok' },
  scripted: { id: 'scripted', label: 'Scripted' },
  none: { id: 'none', label: 'None' },
};

const SORTED_LEGACY_RUNNER_PREFIXES: readonly string[] = Object.keys(
  LEGACY_RUNNER_HARNESS_IDS,
).sort((a, b) => b.length - a.length);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isHarnessCapabilities(value: unknown): value is HarnessCapabilities {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.subagents === 'boolean' &&
    typeof value.planMode === 'boolean' &&
    typeof value.compactionGuard === 'boolean' &&
    typeof value.structuredTools === 'boolean' &&
    typeof value.mcp === 'boolean' &&
    typeof value.nativeChat === 'boolean'
  );
}

export function isHarnessProfile(value: unknown): value is HarnessProfile {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    typeof value.runner === 'string' &&
    value.runner.trim().length > 0 &&
    typeof value.label === 'string' &&
    value.label.trim().length > 0 &&
    (value.description === undefined ||
      (typeof value.description === 'string' && value.description.trim().length > 0)) &&
    (value.extensionVersion === undefined ||
      (typeof value.extensionVersion === 'string' && value.extensionVersion.trim().length > 0)) &&
    isHarnessCapabilities(value.capabilities)
  );
}

/** Concise capability chips for Dispatch and inspection surfaces. */
export function harnessCapabilityChips(
  profile: Pick<HarnessProfile, 'capabilities'>,
): HarnessCapabilityChip[] {
  const { capabilities } = profile;
  const chips: HarnessCapabilityChip[] = [];

  if (capabilities.subagents) {
    chips.push({ key: 'subagents', label: 'Subagents', supported: true });
  } else {
    chips.push({ key: 'threading', label: 'Single-threaded', supported: false });
    chips.push({ key: 'subagents', label: 'No subagents', supported: false });
  }

  chips.push(
    capabilities.planMode
      ? { key: 'planMode', label: 'Plan mode', supported: true }
      : { key: 'planMode', label: 'No plan mode', supported: false },
  );

  chips.push(
    capabilities.compactionGuard
      ? { key: 'compactionGuard', label: 'Compaction', supported: true }
      : { key: 'compactionGuard', label: 'No compaction guard', supported: false },
  );

  if (capabilities.mcp) {
    chips.push({ key: 'mcp', label: 'MCP', supported: true });
  }

  if (!capabilities.structuredTools) {
    chips.push({ key: 'structuredTools', label: 'No structured tools', supported: false });
  }

  if (!capabilities.nativeChat) {
    chips.push({ key: 'nativeChat', label: 'Terminal only', supported: false });
  }

  return chips;
}

/**
 * Resolve a harness identity for eval comparison surfaces, gracefully inferring a
 * deterministic legacy/runner default when historical records lack `harnessProfile`.
 */
export function resolveEvalHarnessIdentity(input: {
  harnessProfile?: HarnessProfile | null;
  runner?: string | null;
  route?: string | null;
}): ResolvedEvalHarnessIdentity {
  if (input.harnessProfile?.id?.trim()) {
    const id = input.harnessProfile.id.trim();
    return {
      id,
      label: input.harnessProfile.label?.trim() || id,
      inferred: false,
    };
  }
  const runnerRaw = input.runner?.trim();
  if (runnerRaw) {
    const normalized = normalizeRunner(runnerRaw);
    const known = LEGACY_RUNNER_HARNESS_IDS[normalized];
    if (known) return { id: known.id, label: known.label, inferred: true };
    return { id: `${normalized}-legacy`, label: `${normalized} (legacy)`, inferred: true };
  }
  const routeRaw = input.route?.trim();
  if (routeRaw) {
    const lower = routeRaw.toLowerCase();
    const known = LEGACY_RUNNER_HARNESS_IDS[normalizeRunner(lower)];
    if (
      known &&
      (Object.hasOwn(LEGACY_RUNNER_HARNESS_IDS, lower) ||
        lower === 'claude-code' ||
        lower === 'agy')
    ) {
      return { id: known.id, label: known.label, inferred: true };
    }
    for (const prefix of SORTED_LEGACY_RUNNER_PREFIXES) {
      if (lower.startsWith(`${prefix}-`) || lower.startsWith(`${prefix}/`)) {
        const mapped = LEGACY_RUNNER_HARNESS_IDS[prefix];
        return { id: mapped.id, label: mapped.label, inferred: true };
      }
    }
  }
  return { id: 'legacy', label: 'legacy', inferred: true };
}

export function formatHarnessModelLabel(harnessId: string, model: string): string {
  return `${harnessId} × ${model}`;
}
