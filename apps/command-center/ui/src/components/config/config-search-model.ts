export interface ConfigSearchablePool {
  machine: string;
  project?: string;
  host?: string;
  slots: ReadonlyArray<{ id: string }>;
}

export interface ConfigSearchableProject {
  name: string;
}

export interface ConfigSearchablePolicy {
  id: string;
  label: string;
  keywords?: readonly string[];
}

export type ConfigSidebarPolicyId = 'maturity' | 'flows' | 'llm' | 'settings';

export interface ConfigSidebarPolicy extends ConfigSearchablePolicy {
  id: ConfigSidebarPolicyId;
  icon: string;
  /** Hover/focus tooltip telling what the page holds and when to open it. */
  tip: string;
}

export const CONFIG_SIDEBAR_POLICIES: readonly ConfigSidebarPolicy[] = [
  {
    id: 'maturity',
    tip: "How far each project's farm integration has come, and the next step to finish it.",
    label: 'Maturity',
    icon: '*',
    keywords: ['projects', 'integration', 'readiness'],
  },
  {
    id: 'flows',
    tip: 'Graph of each dispatch flow, phase by phase, for any project.',
    label: 'Flows',
    icon: '/',
    keywords: ['graph', 'pipeline', 'lanes'],
  },
  {
    id: 'llm',
    tip: 'Model providers, API keys and the model each tier uses.',
    label: 'LLM',
    icon: '~',
    keywords: ['models', 'providers', 'tiers'],
  },
  {
    id: 'settings',
    tip: 'Your preferences: dispatch defaults, chat composer, notifications, features and quick asks.',
    label: 'Settings',
    icon: 's',
    keywords: ['alerts', 'notifications', 'alpha', 'dispatch', 'interface', 'terminal', 'chat'],
  },
];

export interface FilterConfigSidebarInput<
  TPool extends ConfigSearchablePool,
  TProject extends ConfigSearchableProject,
  TPolicy extends ConfigSearchablePolicy,
> {
  query: string;
  pools: readonly TPool[];
  projects: readonly TProject[];
  policies: readonly TPolicy[];
}

export interface FilterConfigSidebarResult<
  TPool extends ConfigSearchablePool,
  TProject extends ConfigSearchableProject,
  TPolicy extends ConfigSearchablePolicy,
> {
  pools: TPool[];
  projects: TProject[];
  policies: TPolicy[];
  totalMatches: number;
  hasQuery: boolean;
}

function includesNormalized(value: string | undefined, needle: string): boolean {
  return value ? value.toLowerCase().includes(needle) : false;
}

export function filterConfigSidebar<
  TPool extends ConfigSearchablePool,
  TProject extends ConfigSearchableProject,
  TPolicy extends ConfigSearchablePolicy,
>({
  query,
  pools,
  projects,
  policies,
}: FilterConfigSidebarInput<TPool, TProject, TPolicy>): FilterConfigSidebarResult<
  TPool,
  TProject,
  TPolicy
> {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return {
      pools: [...pools],
      projects: [...projects],
      policies: [...policies],
      totalMatches: pools.length + projects.length + policies.length,
      hasQuery: false,
    };
  }

  const matchedPools = pools.filter(
    (pool) =>
      includesNormalized(pool.machine, needle) ||
      includesNormalized(pool.project, needle) ||
      includesNormalized(pool.host, needle) ||
      pool.slots.some((slot) => includesNormalized(slot.id, needle)),
  );

  const matchedProjects = projects.filter((project) => includesNormalized(project.name, needle));

  const matchedPolicies = policies.filter(
    (policy) =>
      includesNormalized(policy.label, needle) ||
      includesNormalized(policy.id, needle) ||
      Boolean(policy.keywords?.some((keyword) => includesNormalized(keyword, needle))),
  );

  return {
    pools: matchedPools,
    projects: matchedProjects,
    policies: matchedPolicies,
    totalMatches: matchedPools.length + matchedProjects.length + matchedPolicies.length,
    hasQuery: true,
  };
}
