// methods/config.ts — config.pools, config.pool, config.projects, config.project,
// config.templates, config.templatePreview, config.templateOptions, config.slot.update, config.pool.update
import { existsSync } from 'node:fs';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type {
  ConfigGitHubAccountsResult,
  ConfigPoolParams,
  ConfigPoolRawResult,
  ConfigPoolResult,
  ConfigPoolsResult,
  ConfigPoolUpdateParams,
  ConfigPoolUpdateResult,
  ConfigProjectAutoRecoveryUpdateParams,
  ConfigProjectAutoRecoveryUpdateResult,
  ConfigProjectBacklogUpdateParams,
  ConfigProjectBacklogUpdateResult,
  ConfigProjectParams,
  ConfigProjectResult,
  ConfigProjectsResult,
  ConfigSlotUpdateParams,
  ConfigSlotUpdateResult,
  ConfigTemplateOptionsParams,
  ConfigTemplateOptionsResult,
  ConfigTemplatePreviewParams,
  ConfigTemplatePreviewResult,
  ConfigTemplatesParams,
  ConfigTemplatesResult,
  FlowType,
  ProjectConfig,
  TemplatePreview,
} from '@farmslot/protocol';
import {
  effectiveSlotMode,
  projectPackRoot,
  projectsDirectory,
  readSourceRuntimeSettings,
  slotOverridesProblems,
  usesRuntimeSettings,
  writeSourceRuntimeSettings,
} from '@farmslot/slot-config';

import {
  invalidateProjectVarsCache,
  loadMachinePoolFile,
  loadProjectVars,
  resolveSlot,
  validateAutoRecoveryConfig,
  validateBacklogConfig,
} from '../core/config.js';
import { saveWithConfigBackup } from '../core/config-backups.js';
import { type RawPoolSlot, readSlotRow, updateSlotStatus } from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import { invalidateMachinePoolSnapshot } from '../fleet/machine-pool-snapshot.js';
import {
  loadFleetStatus,
  loadPoolConfig,
  loadPoolConfigs,
  loadProjectConfig,
  loadProjectConfigs,
} from '../fleet/state.js';
import { gatewayGitHubAccounts } from '../integrations/github-accounts.js';
import { publishConfigurationResources } from '../resources/configuration-changes.js';
import type { GitHubAccountsReadInterest } from '../resources/github-account-observation.js';
import { atomicWriteTextFile } from '../run-engine/diff-artifact-utils.js';
import {
  configuredExecutionTemplateOptions,
  projectUsesExecutionTemplateCatalog,
  readConfiguredExecutionTemplateSnapshot,
} from '../tasks/execution-template-catalog.js';
import { listWorkerTemplateOptions } from '../tasks/worker-template-options.js';
import { FLOW_TO_TEMPLATE, generateTaskSchema } from '../tasks/writer.js';

/** Only client-facing configuration replies omit credentials; webhook owners keep the source config. */
function clientProjectConfig(project: ProjectConfig): ProjectConfig {
  if (!project.webhooks) return project;
  const webhooks = { ...project.webhooks };
  delete webhooks.github_secret;
  delete webhooks.jira_secret;
  return { ...project, webhooks };
}

function extractPlaceholders(content: string): string[] {
  const matches = content.match(/\{\{(\w+)\}\}/g);
  if (!matches) return [];
  return [...new Set(matches.map((m) => m.slice(2, -2)))];
}

function fileNameToFlowType(fileName: string): string {
  // Inverse of FLOW_TO_TEMPLATE
  for (const [flow, tmpl] of Object.entries(FLOW_TO_TEMPLATE)) {
    if (tmpl === fileName) return flow;
  }
  return fileName.replace(/\.md$/, '');
}

async function buildTemplatePreview(
  templatesDir: string,
  fileName: string,
): Promise<TemplatePreview> {
  const filePath = path.join(templatesDir, 'worker', fileName);
  const content = await readFile(filePath, 'utf-8');
  const flowType = fileNameToFlowType(fileName);
  return buildTemplatePreviewFromContent(flowType, fileName, content);
}

function buildTemplatePreviewFromContent(
  flowType: string,
  fileName: string,
  content: string,
): TemplatePreview {
  const schema = generateTaskSchema(content, flowType);
  const placeholders = extractPlaceholders(content);
  return { flowType, fileName, schema, placeholders, rawMarkdown: content };
}

function isNodeFsError(err: unknown, code: string): err is NodeJS.ErrnoException {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === code;
}

async function readProjectLearnings(project: string): Promise<ConfigProjectResult['learnings']> {
  const relativePath = `projects/${project}/learnings/LEARNINGS.md`;
  const learningsPath = path.join(projectsDirectory(), project, 'learnings', 'LEARNINGS.md');
  try {
    const [content, info] = await Promise.all([
      readFile(learningsPath, 'utf-8'),
      stat(learningsPath),
    ]);
    return {
      exists: true,
      relativePath,
      content,
      updatedAt: info.mtime.toISOString(),
      sizeBytes: info.size,
    };
  } catch (err) {
    if (isNodeFsError(err, 'ENOENT')) {
      return { exists: false, relativePath, content: '', updatedAt: null, sizeBytes: null };
    }
    throw err;
  }
}

// ─── Existing handlers ───

function normalizeBacklogUpdate(
  update: ConfigProjectBacklogUpdateParams['backlog'],
): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  if (typeof update.autoDispatch?.enabled === 'boolean') {
    raw.auto_dispatch = {
      enabled: update.autoDispatch.enabled,
    };
  }
  return raw;
}

export async function configProjectBacklogUpdate(
  params: ConfigProjectBacklogUpdateParams,
): Promise<ConfigProjectBacklogUpdateResult> {
  const runtimeSettings = await usesRuntimeSettings(params.project);
  const projectFilePath = path.join(
    await projectPackRoot(params.project, path.join(projectsDirectory(), params.project)),
    'project.json',
  );
  if (!existsSync(projectFilePath)) throw new Error(`Project file not found: ${params.project}`);

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await readFile(projectFilePath, 'utf-8'));
    if (runtimeSettings) Object.assign(raw, await readSourceRuntimeSettings(params.project));
  } catch {
    throw new Error(`Invalid project JSON: ${params.project}`);
  }

  const projectName =
    typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : params.project;
  if (projectName !== params.project) {
    throw new Error(`Project name mismatch: expected "${params.project}", got "${projectName}"`);
  }

  const existingBacklog =
    raw.backlog && typeof raw.backlog === 'object' && !Array.isArray(raw.backlog)
      ? (raw.backlog as Record<string, unknown>)
      : {};
  const normalizedUpdate = normalizeBacklogUpdate(params.backlog);
  raw.backlog = {
    ...existingBacklog,
    ...normalizedUpdate,
    ...(existingBacklog.auto_dispatch || normalizedUpdate.auto_dispatch
      ? {
          auto_dispatch: {
            ...(existingBacklog.auto_dispatch &&
            typeof existingBacklog.auto_dispatch === 'object' &&
            !Array.isArray(existingBacklog.auto_dispatch)
              ? existingBacklog.auto_dispatch
              : {}),
            ...((normalizedUpdate.auto_dispatch as Record<string, unknown> | undefined) ?? {}),
          },
        }
      : {}),
  };

  validateBacklogConfig(raw, projectFilePath);

  let backupPath: string;
  if (runtimeSettings)
    backupPath = await writeSourceRuntimeSettings(params.project, { backlog: raw.backlog });
  else {
    backupPath = await saveWithConfigBackup('project', params.project, projectFilePath, () =>
      writeFile(projectFilePath, JSON.stringify(raw, null, 2) + '\n', 'utf-8'),
    );
  }

  invalidateProjectVarsCache(params.project);
  const project = await loadProjectConfig(params.project);
  if (!project) throw new Error(`Project not found after update: ${params.project}`);
  publishConfigurationResources(params.project);
  console.log(`[config] project ${params.project} backlog updated, backup: ${backupPath}`);
  return { ok: true, backup: backupPath, project: clientProjectConfig(project) };
}

export async function configPools(): Promise<ConfigPoolsResult> {
  const pools = await loadPoolConfigs();
  return { pools };
}

export async function configPool(params: ConfigPoolParams): Promise<ConfigPoolResult> {
  const pool = await loadPoolConfig(params.machine);
  if (!pool) throw new GatewayMethodError('NOT_FOUND', `Pool not found: ${params.machine}`);
  return { pool };
}

export async function configProjects(): Promise<ConfigProjectsResult> {
  const projects = await loadProjectConfigs(true);
  return { projects: projects.map(clientProjectConfig) };
}

export async function configProject(params: ConfigProjectParams): Promise<ConfigProjectResult> {
  const project = await loadProjectConfig(params.project, true);
  if (!project) throw new GatewayMethodError('NOT_FOUND', `Project not found: ${params.project}`);
  return {
    project: clientProjectConfig(project),
    learnings: await readProjectLearnings(params.project),
  };
}

// ─── Raw pool JSON for editor ───

export async function configPoolRaw(params: ConfigPoolParams): Promise<ConfigPoolRawResult> {
  return { raw: await readFile(await loadMachinePoolFile(params.machine), 'utf-8') };
}

// ─── Template viewer (Phase 1) ───

export async function configTemplates(
  params: ConfigTemplatesParams,
): Promise<ConfigTemplatesResult> {
  const projectVars = await loadProjectVars(params.project);
  const workerDir = path.join(projectVars.projectTemplatesDir, 'worker');
  if (!existsSync(workerDir)) {
    return { templates: [] };
  }
  const files = await readdir(workerDir);
  const mdFiles = files.filter((f) => f.endsWith('.md')).sort();
  const templates = await Promise.all(
    mdFiles.map((f) => buildTemplatePreview(projectVars.projectTemplatesDir, f)),
  );
  return { templates };
}

export async function configTemplateOptions(
  params: ConfigTemplateOptionsParams,
): Promise<ConfigTemplateOptionsResult> {
  if (!params.unfiltered && !params.flowType) {
    throw new Error('config.templateOptions requires flowType unless unfiltered is true');
  }
  const projectVars = await loadProjectVars(params.project);
  const options = params.flowType
    ? await listWorkerTemplateOptions(projectVars, params.flowType)
    : (
        await Promise.all(
          Object.keys(FLOW_TO_TEMPLATE).map((flow) =>
            listWorkerTemplateOptions(projectVars, flow as FlowType),
          ),
        )
      ).flat();
  if (!projectUsesExecutionTemplateCatalog(projectVars)) return { options };
  return {
    options,
    executionTemplates: await configuredExecutionTemplateOptions(projectVars, {
      ...(params.flowType ? { flow: params.flowType } : {}),
      ...(params.unfiltered
        ? { unfiltered: true }
        : {
            ...(params.platform ? { platform: params.platform } : {}),
            ...(params.runMode ? { runMode: params.runMode } : {}),
            ...(params.domain ? { domain: params.domain } : {}),
            ...(params.executionTemplateId ? { explicitId: params.executionTemplateId } : {}),
          }),
    }),
  };
}

export async function configTemplatePreview(
  params: ConfigTemplatePreviewParams,
): Promise<ConfigTemplatePreviewResult> {
  const projectVars = await loadProjectVars(params.project);
  if (params.executionTemplateId) {
    if (!params.executionTemplateSourceId || !params.executionTemplateSha256) {
      throw new Error('Execution-template preview requires its source id and source digest.');
    }
    const snapshot = await readConfiguredExecutionTemplateSnapshot(projectVars, {
      flow: params.flowType,
      id: params.executionTemplateId,
      sourceId: params.executionTemplateSourceId,
      sha256: params.executionTemplateSha256,
    });
    return {
      template: buildTemplatePreviewFromContent(
        params.flowType,
        snapshot.entry.relativePath,
        snapshot.markdown,
      ),
    };
  }
  const fileName = FLOW_TO_TEMPLATE[params.flowType] ?? `${params.flowType}.md`;
  const filePath = path.join(projectVars.projectTemplatesDir, 'worker', fileName);
  if (!existsSync(filePath)) {
    throw new Error(`Template not found: ${fileName} for project ${params.project}`);
  }
  const template = await buildTemplatePreview(projectVars.projectTemplatesDir, fileName);
  return { template };
}

// Build the .farm-status.json fields to write when a slot's mode/enabled
// changes. Resets stale custom/disabled lifecycle when leaving those modes —
// otherwise dispatch validation stays blocked even after the pool is fixed.
function statusFieldsForModeChange(
  mode: string | undefined,
  enabled: boolean | undefined,
  prevLifecycle: string | undefined,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (enabled !== undefined) fields.enabled = enabled;
  if (mode !== undefined) {
    fields.mode = mode;
    if (mode === 'custom') {
      fields.lifecycle = 'manual';
      fields.phase = null;
    } else if (mode === 'disabled') {
      fields.lifecycle = 'disabled';
      fields.phase = null;
    } else if (
      prevLifecycle === 'custom' ||
      prevLifecycle === 'disabled' ||
      prevLifecycle === 'manual'
    ) {
      fields.lifecycle = 'ready';
      fields.phase = null;
    }
  }
  // A disabled slot is never dispatchable; re-enabling leaves `dispatchable` to the next health refresh.
  if (fields.lifecycle === 'disabled' || fields.enabled === false) fields.dispatchable = false;
  return fields;
}

/** Refuse a pool write the slot loader would reject, before it reaches the file. */
function assertSlotOverridesValid(
  slot: Pick<RawPoolSlot, 'id' | 'fixture_overrides' | 'vars' | 'resources'>,
) {
  const problems = slotOverridesProblems(slot);
  if (problems.length > 0) {
    throw new GatewayMethodError(
      'INVALID_SLOT_OVERRIDES',
      `Slot ${slot.id} has invalid overrides: ${problems.join('; ')}`,
    );
  }
}

function canonicalStringMap(map: unknown): string {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return '{}';
  const entries = Object.entries(map as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return JSON.stringify(Object.fromEntries(entries));
}

// ─── Slot enable/disable (Phase 3) ───

export async function configSlotUpdate(
  params: ConfigSlotUpdateParams,
): Promise<ConfigSlotUpdateResult> {
  const { slotId, update } = params;

  // Check lifecycle — refuse for in-flight slots
  const fleet = await loadFleetStatus();
  const slotStatus = fleet.slots.find((s) => s.slot === slotId);
  if (slotStatus && slotStatus.lifecycle === 'busy') {
    throw new Error(
      `Cannot update slot ${slotId}: slot is busy (${slotStatus.phase ?? 'unknown'})`,
    );
  }

  // Find slot in pool JSON
  const resolved = await resolveSlot(slotId);
  const poolFilePath = resolved.poolFile;
  // The supplied maps are checked as maps before an empty one can mean "remove the field".
  assertSlotOverridesValid({
    id: slotId,
    fixture_overrides: update.fixtureOverrides,
    vars: update.vars,
  });
  /** The pool as this update leaves it, read from the file at the time of the call. */
  const patchedPool = async () => {
    const raw = JSON.parse(await readFile(poolFilePath, 'utf-8'));
    const slotIdx = raw.slots.findIndex((s: { id: string }) => s.id === slotId);
    if (slotIdx === -1) throw new Error(`Slot ${slotId} not found in pool file`);
    const slot = raw.slots[slotIdx];
    if (update.enabled !== undefined) slot.enabled = update.enabled;
    if (update.mode !== undefined) slot.mode = update.mode;
    // Optimistic concurrency guard inside the serialized save queue so two tabs editing the
    // same override map cannot silently overwrite each other.
    if (
      update.fixtureOverrides !== undefined &&
      update.expectedFixtureOverrides !== undefined &&
      canonicalStringMap(slot.fixture_overrides) !==
        canonicalStringMap(update.expectedFixtureOverrides)
    ) {
      throw new GatewayMethodError(
        'SLOT_CONFIG_CONFLICT',
        `Slot ${slotId} fixture_overrides changed in another session; reload and retry.`,
      );
    }
    if (
      update.vars !== undefined &&
      update.expectedVars !== undefined &&
      canonicalStringMap(slot.vars) !== canonicalStringMap(update.expectedVars)
    ) {
      throw new GatewayMethodError(
        'SLOT_CONFIG_CONFLICT',
        `Slot ${slotId} vars changed in another session; reload and retry.`,
      );
    }
    // Whole-map replacement keeps every other slot field as the pool file has it.
    for (const [field, value] of [
      ['fixture_overrides', update.fixtureOverrides],
      ['vars', update.vars],
    ] as const) {
      if (value === undefined) continue;
      if (Object.keys(value).length === 0) delete slot[field];
      else slot[field] = value;
    }
    // The slot as it will be written, so a var that collides with its resources is refused too.
    if (update.fixtureOverrides !== undefined || update.vars !== undefined)
      assertSlotOverridesValid(slot);
    return { raw, slot };
  };
  // Refuse a bad edit before the save queue takes a backup for it.
  let written = await patchedPool();

  // Backup + write
  // Re-read and merged inside the per-file save queue: a concurrent edit to another slot of
  // this pool is kept instead of being overwritten by a snapshot read before it landed.
  // A temp file renamed over the pool: a refresh never reads it half-written (F306).
  const backupPath = await saveWithConfigBackup(
    'pool',
    path.basename(poolFilePath),
    poolFilePath,
    async () => {
      written = await patchedPool();
      await atomicWriteTextFile(poolFilePath, JSON.stringify(written.raw, null, 2) + '\n');
    },
  );

  invalidateMachinePoolSnapshot(path.dirname(poolFilePath));

  // Sync into .farm-status.json + cache now — server.ts also calls fleetRefresh()
  // after this returns, but that runs SSH/device health checks and can take 30s+,
  // long enough for a follow-up dispatch to read stale state and fail validation.
  // From the slot as written, not the patch: `enabled: false` disables it whatever its mode says.
  // The previous lifecycle is the raw row's: the storage overlay reports `disabled` for a missing
  // volume, which would turn a held or busy row ready on an enabled-only update.
  // An overrides-only edit leaves the slot's status row alone.
  if (update.enabled !== undefined || update.mode !== undefined) {
    const mode = effectiveSlotMode(written.slot);
    const rawRow = await readSlotRow(slotId);
    const prevLifecycle =
      typeof rawRow?.lifecycle === 'string' ? rawRow.lifecycle : slotStatus?.lifecycle;
    await updateSlotStatus(
      slotId,
      statusFieldsForModeChange(mode, mode !== 'disabled', prevLifecycle),
    );
  }
  await loadFleetStatus(true);

  publishConfigurationResources();
  console.log(`[config] slot ${slotId} updated: ${JSON.stringify(update)}, backup: ${backupPath}`);
  return { ok: true };
}

// ─── Pool JSON editor (Phase 4) ───

export async function configPoolUpdate(
  params: ConfigPoolUpdateParams,
): Promise<ConfigPoolUpdateResult> {
  const { machine, content } = params;

  // Validate JSON
  let parsed: any;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error('Invalid JSON');
  }

  // Structural validation
  if (parsed.machine !== machine) {
    throw new Error(`Machine name mismatch: expected "${machine}", got "${parsed.machine}"`);
  }
  if (!Array.isArray(parsed.slots) || parsed.slots.length === 0) {
    throw new Error('Pool must have a non-empty slots array');
  }
  for (const slot of parsed.slots) {
    if (!slot.id || !slot.repo || !slot.session) {
      throw new Error(`Slot missing required fields (id, repo, session): ${JSON.stringify(slot)}`);
    }
    assertSlotOverridesValid(slot);
  }

  const poolFilePath = await loadMachinePoolFile(machine);

  // Backup + write
  const backupPath = await saveWithConfigBackup(
    'pool',
    path.basename(poolFilePath),
    poolFilePath,
    () => atomicWriteTextFile(poolFilePath, content.endsWith('\n') ? content : content + '\n'),
  );

  invalidateMachinePoolSnapshot(path.dirname(poolFilePath));

  // Sync mode/enabled changes into .farm-status.json + cache now — see
  // configSlotUpdate above for why this is needed before fleetRefresh.
  const fleet = await loadFleetStatus();
  const prevSlots = new Map(fleet.slots.map((s) => [s.slot, s]));
  for (const slot of parsed.slots as RawPoolSlot[]) {
    const prev = prevSlots.get(slot.id);
    if (!prev) continue;
    const newMode = effectiveSlotMode(slot);
    const newEnabled = newMode !== 'disabled';
    // From the raw row, not the storage overlay, which reports `disabled` for a missing volume
    // (see configSlotUpdate).
    const rawRow = await readSlotRow(slot.id);
    const prevEnabled = typeof rawRow?.enabled === 'boolean' ? rawRow.enabled : prev.enabled;
    const prevLifecycle = typeof rawRow?.lifecycle === 'string' ? rawRow.lifecycle : prev.lifecycle;
    // Infer previous mode from fleet status lifecycle/enabled
    const prevMode = !prevEnabled ? 'disabled' : prevLifecycle === 'manual' ? 'custom' : 'dispatch';
    if (prevMode === newMode && prevEnabled === newEnabled) continue;
    const fields = statusFieldsForModeChange(
      prevMode === newMode ? undefined : newMode,
      prevEnabled === newEnabled ? undefined : newEnabled,
      prevLifecycle,
    );
    await updateSlotStatus(slot.id, fields);
  }
  await loadFleetStatus(true);

  publishConfigurationResources();
  console.log(`[config] pool ${machine} updated, backup: ${backupPath}`);
  return { ok: true, backup: backupPath };
}

function normalizeAutoRecoveryUpdate(
  update: ConfigProjectAutoRecoveryUpdateParams['autoRecovery'],
): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  if (typeof update.enabled === 'boolean') raw.enabled = update.enabled;
  if (update.maxAttempts !== undefined) raw.maxAttempts = update.maxAttempts;
  if (update.allowedSteps !== undefined) raw.allowedSteps = update.allowedSteps;
  if (update.allowedCategories !== undefined) raw.allowedCategories = update.allowedCategories;
  if (update.disabledPatterns !== undefined) raw.disabled_patterns = update.disabledPatterns;
  if (update.llm !== undefined) {
    raw.llm = {
      ...(typeof update.llm.enabled === 'boolean' ? { enabled: update.llm.enabled } : {}),
      ...(update.llm.dailyUsdCap !== undefined ? { dailyUsdCap: update.llm.dailyUsdCap } : {}),
      ...(update.llm.timeoutMs !== undefined ? { timeoutMs: update.llm.timeoutMs } : {}),
    };
  }
  return raw;
}

export async function configProjectAutoRecoveryUpdate(
  params: ConfigProjectAutoRecoveryUpdateParams,
): Promise<ConfigProjectAutoRecoveryUpdateResult> {
  const runtimeSettings = await usesRuntimeSettings(params.project);
  const projectFilePath = path.join(
    await projectPackRoot(params.project, path.join(projectsDirectory(), params.project)),
    'project.json',
  );
  if (!existsSync(projectFilePath)) throw new Error(`Project file not found: ${params.project}`);

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await readFile(projectFilePath, 'utf-8'));
    if (runtimeSettings) Object.assign(raw, await readSourceRuntimeSettings(params.project));
  } catch {
    throw new Error(`Invalid project JSON: ${params.project}`);
  }

  const projectName =
    typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : params.project;
  if (projectName !== params.project) {
    throw new Error(`Project name mismatch: expected "${params.project}", got "${projectName}"`);
  }

  const existingAutoRecovery =
    raw.auto_recovery && typeof raw.auto_recovery === 'object' && !Array.isArray(raw.auto_recovery)
      ? (raw.auto_recovery as Record<string, unknown>)
      : {};
  const normalizedUpdate = normalizeAutoRecoveryUpdate(params.autoRecovery);
  raw.auto_recovery = {
    ...existingAutoRecovery,
    ...normalizedUpdate,
    ...(existingAutoRecovery.llm || normalizedUpdate.llm
      ? {
          llm: {
            ...(existingAutoRecovery.llm &&
            typeof existingAutoRecovery.llm === 'object' &&
            !Array.isArray(existingAutoRecovery.llm)
              ? existingAutoRecovery.llm
              : {}),
            ...(normalizedUpdate.llm ?? {}),
          },
        }
      : {}),
  };

  validateAutoRecoveryConfig(raw, projectFilePath);

  let backupPath: string;
  if (runtimeSettings)
    backupPath = await writeSourceRuntimeSettings(params.project, {
      auto_recovery: raw.auto_recovery,
    });
  else {
    backupPath = await saveWithConfigBackup('project', params.project, projectFilePath, () =>
      writeFile(projectFilePath, JSON.stringify(raw, null, 2) + '\n', 'utf-8'),
    );
  }

  invalidateProjectVarsCache(params.project);
  const project = await loadProjectConfig(params.project);
  if (!project) throw new Error(`Project not found after update: ${params.project}`);
  publishConfigurationResources(params.project);
  console.log(`[config] project ${params.project} auto_recovery updated, backup: ${backupPath}`);
  return { ok: true, backup: backupPath, project: clientProjectConfig(project) };
}

export async function configGitHubAccounts(
  params: unknown,
  interest?: GitHubAccountsReadInterest,
): Promise<ConfigGitHubAccountsResult> {
  if (!params || typeof params !== 'object' || Array.isArray(params))
    throw new Error('Parameters must be an object');
  const refresh = (params as { refresh?: unknown }).refresh;
  if (refresh !== undefined && typeof refresh !== 'boolean')
    throw new Error('refresh must be boolean');
  return gatewayGitHubAccounts(refresh === true, interest);
}
