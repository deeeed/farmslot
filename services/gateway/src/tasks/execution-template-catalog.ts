import path from 'node:path';

import {
  executionTemplateCatalogFlow,
  type ExecutionTemplateEntry,
  executionTemplateEntryParticipates,
  executionTemplateReference,
  ExecutionTemplateSelectionError,
  type ExecutionTemplateSource,
  executionTemplateSourceParticipates,
  listCompatibleExecutionTemplates,
  listExecutionTemplates,
  projectWorkerTemplateSource,
  readExecutionTemplateSnapshot,
  type ResolvedExecutionTemplateSources,
  type SelectedExecutionTemplate,
  selectExecutionTemplate,
} from '@farmslot/agent-runtime';
import {
  EXECUTION_TEMPLATE_DOMAIN_LABEL_PREFIX,
  type ExecutionTemplateCatalogOption,
  type ExecutionTemplateOptions,
  type ExecutionTemplateReference,
  type ExecutionTemplateRunMode,
  type RunSkillsSourceOverride,
  toPortableSkillsSourceOverride,
} from '@farmslot/protocol';
import {
  currentProjectSources,
  resolveEffectiveDomain,
  resolveSourceBinding,
} from '@farmslot/slot-config';

import type { ProjectVars, SlotVars } from '../core/config.js';
import {
  executionTemplateSourceDirty,
  executionTemplateSourceRevision,
  resolveConfiguredExecutionTemplateSources,
} from '../host-services/execution-template-sources.js';
import { skillsOverrideEnv } from '../host-services/skills-source-override.js';

import {
  type EvalCandidateTemplate,
  readEvalCandidateTemplate,
} from './eval-candidate-template.js';

export interface ExecutionTemplateCatalogQuery {
  flow?: string;
  platform?: string;
  /**
   * Run mode of the run being resolved. Templates declare none; it only feeds
   * the project default rules (`defaults[].when.runMode`).
   */
  runMode?: ExecutionTemplateRunMode;
  domain?: string;
  explicitId?: string;
  /** Include domain-restricted sources and skip flow/platform/domain filters. */
  unfiltered?: boolean;
  /** Optional per-run environment override (e.g. isolated local Skills checkout). */
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedConfiguredExecutionTemplate extends SelectedExecutionTemplate {
  markdown: string;
}

export interface ResolvedSlotExecutionTemplate extends ResolvedConfiguredExecutionTemplate {
  effectiveDomain?: string;
}

export interface ConfiguredExecutionTemplateSnapshot {
  entry: ExecutionTemplateEntry;
  markdown: string;
}

function projectPackRoot(projectVars: ProjectVars): string {
  return path.dirname(projectVars.projectConfig);
}

/** Preview, selection and node support resolve the same configured source bindings. */
export async function configuredExecutionTemplateSources(
  projectVars: ProjectVars,
  options?: { env?: NodeJS.ProcessEnv },
): Promise<ResolvedExecutionTemplateSources> {
  const root = projectPackRoot(projectVars);
  const sources = currentProjectSources() ?? projectVars.sourceContext;
  return resolveConfiguredExecutionTemplateSources(projectVars.projectJson.execution_templates, {
    projectPackRoot: root,
    ...(options?.env ? { env: options.env } : {}),
    resolveSourceBinding: sources
      ? (selection) => resolveSourceBinding(selection, sources.materialization)
      : undefined,
  });
}

async function configuredCatalog(
  projectVars: ProjectVars,
  options?: { env?: NodeJS.ProcessEnv },
): Promise<ResolvedExecutionTemplateSources> {
  const root = projectPackRoot(projectVars);
  const configured = await configuredExecutionTemplateSources(projectVars, options);
  return {
    sources: [
      projectWorkerTemplateSource(
        projectVars.projectName,
        projectVars.projectTemplatesDir,
        await executionTemplateSourceRevision(root),
        await executionTemplateSourceDirty(root),
      ),
      ...configured.sources,
    ],
    unavailable: configured.unavailable,
  };
}

function domainFilteredSources(
  sources: ExecutionTemplateSource[],
  query: ExecutionTemplateCatalogQuery,
): ExecutionTemplateOptions['filteredSources'] {
  const enablingBySource = new Map<string, Set<string>>();
  const participating: ExecutionTemplateSource[] = [];
  for (const source of sources) {
    if (executionTemplateSourceParticipates(source, query.domain)) {
      participating.push(source);
    } else {
      enablingBySource.set(source.id, new Set(source.domains ?? []));
    }
  }
  // Entry-label gates inside participating sources hide templates just as
  // silently as a dropped source; report them under their source id too.
  const relevant = listExecutionTemplates({
    sources: participating,
    flow: query.flow,
    includeShadowed: false,
    ...(query.platform ? { platform: query.platform } : {}),
  });
  for (const entry of relevant) {
    if (executionTemplateEntryParticipates(entry, query.domain)) continue;
    const entryDomains = entry.labels
      .filter((label) => label.startsWith(EXECUTION_TEMPLATE_DOMAIN_LABEL_PREFIX))
      .map((label) => label.slice(EXECUTION_TEMPLATE_DOMAIN_LABEL_PREFIX.length));
    // Same intersection rule as the explicit-id diagnostic in select.ts: when
    // the source also declares domains, only domains passing BOTH gates may be
    // advertised — an empty intersection is an unreachable authoring error.
    const source = sources.find((candidate) => candidate.id === entry.sourceId);
    const advertised =
      source?.domains && source.domains.length > 0
        ? entryDomains.filter((domain) => source.domains!.includes(domain))
        : entryDomains;
    if (advertised.length === 0) continue;
    const domains = enablingBySource.get(entry.sourceId) ?? new Set<string>();
    for (const domain of advertised) domains.add(domain);
    enablingBySource.set(entry.sourceId, domains);
  }
  return [...enablingBySource.entries()]
    .filter(([, domains]) => domains.size > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, domains]) => ({
      id,
      reason: 'domain-restricted' as const,
      domains: [...domains].sort((a, b) => a.localeCompare(b)),
    }));
}

function catalogOption(
  entry: ExecutionTemplateEntry,
  source?: ExecutionTemplateSource,
): ExecutionTemplateCatalogOption {
  return {
    ...executionTemplateReference(entry),
    title: entry.title,
    ...(entry.description ? { description: entry.description } : {}),
    sourceKind: entry.sourceKind,
    ...(source?.domains && source.domains.length > 0 ? { sourceDomains: [...source.domains] } : {}),
    ...(entry.shadowedBy ? { shadowedBy: entry.shadowedBy } : {}),
  };
}

export function projectUsesExecutionTemplateCatalog(projectVars: ProjectVars): boolean {
  return projectVars.projectJson.execution_templates !== undefined;
}

export function availableExecutionTemplateDomains(projectVars: ProjectVars): string[] {
  const domains = new Set<string>();
  for (const domain of Object.keys(projectVars.projectJson.command_env?.domains ?? {})) {
    domains.add(domain);
  }
  for (const source of projectVars.projectJson.execution_templates?.sources ?? []) {
    for (const domain of source.domains ?? []) domains.add(domain);
  }
  for (const rule of projectVars.projectJson.execution_templates?.defaults ?? []) {
    if (rule.when.domain) domains.add(rule.when.domain);
  }
  return [...domains].sort((a, b) => a.localeCompare(b));
}

export async function configuredExecutionTemplateOptions(
  projectVars: ProjectVars,
  query: ExecutionTemplateCatalogQuery,
): Promise<ExecutionTemplateOptions> {
  if (!projectUsesExecutionTemplateCatalog(projectVars)) {
    throw new Error(`Project "${projectVars.projectName}" has no execution-template catalog.`);
  }

  const { sources, unavailable } = await configuredCatalog(
    projectVars,
    query.env ? { env: query.env } : undefined,
  );
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const defaults = projectVars.projectJson.execution_templates?.defaults;
  const toOptions = (entries: ExecutionTemplateEntry[]): ExecutionTemplateCatalogOption[] =>
    entries.map((entry) => catalogOption(entry, sourceById.get(entry.sourceId)));

  if (query.unfiltered) {
    const listed = listExecutionTemplates({
      sources,
      includeShadowed: true,
      ...(query.flow ? { flow: query.flow } : {}),
    });
    return {
      configured: true,
      options: toOptions(listed),
      availableDomains: availableExecutionTemplateDomains(projectVars),
      unavailableSources: unavailable,
      filteredSources: [],
      ...(defaults && defaults.length > 0 ? { defaults } : {}),
    };
  }

  if (!query.flow) {
    throw new Error('Execution-template catalog queries require flow unless unfiltered.');
  }

  const flow = executionTemplateCatalogFlow(
    sources,
    projectVars.projectJson.qa?.profiles,
    query.flow,
    query.explicitId,
  );
  const options = query.platform
    ? listCompatibleExecutionTemplates({
        sources,
        flow,
        platform: query.platform,
        ...(query.domain ? { domain: query.domain } : {}),
      })
    : listExecutionTemplates({
        sources: sources.filter((source) =>
          executionTemplateSourceParticipates(source, query.domain),
        ),
        flow,
        includeShadowed: false,
      }).filter((entry) => executionTemplateEntryParticipates(entry, query.domain));

  let selected: SelectedExecutionTemplate | undefined;
  if (query.platform) {
    try {
      selected = selectExecutionTemplate({
        sources,
        flow,
        platform: query.platform,
        ...(query.runMode ? { runMode: query.runMode } : {}),
        ...(query.domain ? { domain: query.domain } : {}),
        ...(query.explicitId ? { explicitId: query.explicitId } : {}),
        defaults,
      });
    } catch (error) {
      if (
        !(error instanceof ExecutionTemplateSelectionError) ||
        (error.code !== 'ambiguous' && error.code !== 'no-compatible-template')
      ) {
        throw error;
      }
      // Options remain useful when no implicit choice is possible; the caller
      // must select one of the returned exact ids.
    }
  }

  return {
    configured: true,
    options: toOptions(options),
    availableDomains: availableExecutionTemplateDomains(projectVars),
    ...(selected
      ? {
          selectedId: selected.entry.id,
          selectionReason: selected.reason,
        }
      : {}),
    unavailableSources: unavailable,
    filteredSources: domainFilteredSources(sources, { ...query, flow }),
    ...(defaults && defaults.length > 0 ? { defaults } : {}),
  };
}

export async function resolveConfiguredExecutionTemplate(
  projectVars: ProjectVars,
  query: Required<Pick<ExecutionTemplateCatalogQuery, 'flow' | 'runMode'>> &
    Pick<ExecutionTemplateCatalogQuery, 'platform' | 'domain' | 'explicitId' | 'env'>,
): Promise<ResolvedConfiguredExecutionTemplate> {
  if (!projectUsesExecutionTemplateCatalog(projectVars)) {
    throw new Error(`Project "${projectVars.projectName}" has no execution-template catalog.`);
  }
  const { sources } = await configuredCatalog(
    projectVars,
    query.env ? { env: query.env } : undefined,
  );
  const selected = selectExecutionTemplate({
    sources,
    flow: executionTemplateCatalogFlow(
      sources,
      projectVars.projectJson.qa?.profiles,
      query.flow,
      query.explicitId,
    ),
    platform: query.platform,
    runMode: query.runMode,
    ...(query.domain ? { domain: query.domain } : {}),
    ...(query.explicitId ? { explicitId: query.explicitId } : {}),
    defaults: projectVars.projectJson.execution_templates?.defaults,
  });
  const snapshot = readExecutionTemplateSnapshot(selected.entry);
  return { ...selected, markdown: snapshot.markdown };
}

function skillsCatalogEnv(override?: RunSkillsSourceOverride): NodeJS.ProcessEnv | undefined {
  return override && { ...process.env, ...skillsOverrideEnv(override) };
}

export async function readConfiguredExecutionTemplateSnapshot(
  projectVars: ProjectVars,
  query: Pick<ExecutionTemplateCatalogQuery, 'flow'> & {
    id: string;
    sourceId: string;
    sha256: string;
    candidateTemplate?: EvalCandidateTemplate;
    /** The run's Skills binding: its template is read from that snapshot, not the base checkout. */
    runSkillsSource?: RunSkillsSourceOverride;
  },
): Promise<ConfiguredExecutionTemplateSnapshot> {
  if (query.candidateTemplate) return readEvalCandidateTemplate(query.candidateTemplate);
  if (!projectUsesExecutionTemplateCatalog(projectVars)) {
    throw new Error(`Project "${projectVars.projectName}" has no execution-template catalog.`);
  }
  const { sources } = await configuredCatalog(projectVars, {
    env: skillsCatalogEnv(query.runSkillsSource),
  });
  const entry = listExecutionTemplates({
    sources,
    ...(query.flow
      ? {
          flow: executionTemplateCatalogFlow(
            sources,
            projectVars.projectJson.qa?.profiles,
            query.flow,
            query.id,
          ),
        }
      : {}),
    includeShadowed: true,
  }).find((candidate) => candidate.id === query.id && candidate.sourceId === query.sourceId);
  if (!entry) {
    throw new Error(
      `Execution template "${query.id}" from source "${query.sourceId}" is no longer available.`,
    );
  }
  if (entry.sha256 !== query.sha256) {
    throw new Error(
      `Execution template "${query.id}" changed after catalog resolution. Refresh the catalog and preview it again.`,
    );
  }
  return { entry, markdown: readExecutionTemplateSnapshot(entry).markdown };
}

export async function resolveConfiguredExecutionTemplateForSlot(
  projectVars: ProjectVars,
  query: {
    flow: string;
    platform: string;
    runMode: ExecutionTemplateRunMode;
    explicitDomain?: string;
    slotDomain?: string;
    explicitId?: string;
    candidateTemplate?: EvalCandidateTemplate;
    env?: NodeJS.ProcessEnv;
  },
): Promise<ResolvedSlotExecutionTemplate> {
  const effectiveDomain = resolveEffectiveDomain(query.explicitDomain, query.slotDomain);
  if (query.candidateTemplate) {
    const selected = await readEvalCandidateTemplate(query.candidateTemplate, {
      flow: query.flow,
      platform: query.platform,
      domain: effectiveDomain,
    });
    return { ...selected, effectiveDomain };
  }
  return {
    ...(await resolveConfiguredExecutionTemplate(projectVars, {
      flow: query.flow,
      platform: query.platform,
      runMode: query.runMode,
      ...(effectiveDomain ? { domain: effectiveDomain } : {}),
      ...(query.explicitId ? { explicitId: query.explicitId } : {}),
      ...(query.env ? { env: query.env } : {}),
    })),
    ...(effectiveDomain ? { effectiveDomain } : {}),
  };
}

/**
 * Single run-aware execution-template selection path shared by run creation,
 * slot claim, write-task, and existing-runtime hydration so every lifecycle
 * phase resolves against the exact same per-run Skills override and provenance.
 */
export async function resolveConfiguredExecutionTemplateForRunSlot(
  projectVars: ProjectVars,
  slotVars: Pick<SlotVars, 'platform' | 'domain'>,
  runContext: {
    flowType: string;
    mode?: ExecutionTemplateRunMode;
    domain?: string;
    executionTemplateId?: string;
    candidateTemplate?: EvalCandidateTemplate;
    skillsSourceOverride?: RunSkillsSourceOverride;
  },
): Promise<ResolvedSlotExecutionTemplate> {
  if (!runContext.mode) {
    throw new Error('Configured execution-template selection requires an explicit run mode.');
  }
  const skillsEnv = skillsCatalogEnv(runContext.skillsSourceOverride);
  const selected = await resolveConfiguredExecutionTemplateForSlot(projectVars, {
    flow: runContext.flowType,
    candidateTemplate: runContext.candidateTemplate,
    platform: slotVars.platform,
    runMode: runContext.mode,
    ...(runContext.domain ? { explicitDomain: runContext.domain } : {}),
    ...(slotVars.domain ? { slotDomain: slotVars.domain } : {}),
    ...(runContext.executionTemplateId ? { explicitId: runContext.executionTemplateId } : {}),
    ...(skillsEnv ? { env: skillsEnv } : {}),
  });
  if (!runContext.skillsSourceOverride) return selected;
  const reference = withSkillsSourceOverrideProvenance(
    projectVars,
    selected.reference,
    runContext.skillsSourceOverride,
  );
  return reference === selected.reference ? selected : { ...selected, reference };
}

/**
 * Stamp the portable override onto a template selected from the env-backed
 * `METAMASK_SKILLS_DIR` source; other sources keep their reference unchanged.
 * Source-managed sources cannot be overridden and are refused.
 */
export function withSkillsSourceOverrideProvenance(
  projectVars: ProjectVars,
  reference: ExecutionTemplateReference,
  skillsSourceOverride: RunSkillsSourceOverride,
): ExecutionTemplateReference {
  const selectedSourceConfig = projectVars.projectJson.execution_templates?.sources?.find(
    (source) => source.id === reference.sourceId,
  );
  if (selectedSourceConfig?.root.sourceId) {
    throw new Error(
      `skillsSourceOverride cannot override source-managed execution-template source "${selectedSourceConfig.id}" (sourceId "${selectedSourceConfig.root.sourceId}"); configure an env-backed METAMASK_SKILLS_DIR source or omit skillsSourceOverride.`,
    );
  }
  if (selectedSourceConfig?.root.env !== 'METAMASK_SKILLS_DIR') return reference;
  return {
    ...reference,
    skillsSourceOverride: toPortableSkillsSourceOverride(skillsSourceOverride),
  };
}
