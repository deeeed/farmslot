/** Ordered capability identifiers evaluated for each registered farm pack. */
export const PROJECT_INTEGRATION_CAPABILITY_IDS = [
  'hooks-slots',
  'recipes',
  'templates-gate',
  'debrief-retros',
  'learnings',
  'skills-docs',
] as const;

export type ProjectIntegrationCapabilityId = (typeof PROJECT_INTEGRATION_CAPABILITY_IDS)[number];

/** Per-capability readiness classification. `unknown` is used when a local repo checkout is not inspectable on the gateway host. */
export type ProjectIntegrationCapabilityStatus = 'ready' | 'partial' | 'missing' | 'unknown';

/** Maturity ladder level from L1 (basic pack & hooks) to L5 (full self-improvement loop). */
export type ProjectIntegrationLevel = 1 | 2 | 3 | 4 | 5;

export type ProjectIntegrationLevelKey = `L${ProjectIntegrationLevel}`;

export const PROJECT_INTEGRATION_LEVEL_LABELS: Readonly<Record<ProjectIntegrationLevel, string>> = {
  1: 'L1 Basic',
  2: 'L2 Recipes',
  3: 'L3 Templates',
  4: 'L4 Retros',
  5: 'L5 Full Loop',
};

export function projectIntegrationLevelLabel(level: ProjectIntegrationLevel): string {
  return PROJECT_INTEGRATION_LEVEL_LABELS[level];
}

export interface ProjectIntegrationCheck {
  /** Stable capability identifier. */
  id: ProjectIntegrationCapabilityId;
  /** Full human-readable capability label. */
  label: string;
  /** Compact label for UI badges and CLI table headers. */
  shortLabel: string;
  /** Maturity ladder level unlocked by this capability. */
  targetLevel: ProjectIntegrationLevel;
  /** True for bonus repo-checkout checks that do not cap the L1-L5 ladder. */
  optional?: boolean;
  /** Evaluated readiness status. */
  status: ProjectIntegrationCapabilityStatus;
  /** Short one-line summary of the observed state. */
  summary: string;
  /** Satisfied sub-checks. */
  present: string[];
  /** Missing or incomplete sub-checks. */
  missing: string[];
  /** Optional supplementary diagnostic detail (for example symlink parity or remote-only notice). */
  detail?: string;
}

export interface ProjectIntegrationMaturitySummary {
  ready: number;
  partial: number;
  missing: number;
  unknown: number;
}

export interface ProjectIntegrationMaturity {
  /** Registered project pack name. */
  project: string;
  /** Overall integration maturity level (`1` to `5`). */
  level: ProjectIntegrationLevel;
  /** Human-readable level badge (e.g. `L4 Retros`). */
  levelLabel: string;
  /** Total pool slots bound to this project. */
  boundSlots: number;
  /** Bound slots currently enabled and not in disabled mode. */
  enabledSlots: number;
  /** Number of unique local slot checkouts inspected on the gateway host. */
  localCheckoutsInspected: number;
  /** Count of checks by readiness status. */
  summary: ProjectIntegrationMaturitySummary;
  /** Ordered capability readiness checks. */
  checks: ProjectIntegrationCheck[];
  /** Top 1-3 concrete, highest-leverage actions to level up this farm. */
  nextSteps: string[];
  /** Present when the project pack could not be parsed or located cleanly. */
  packError?: string;
}
