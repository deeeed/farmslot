// onboarding/pack-parity.ts — advisory parity of a project pack against the Farmslot
// baseline: workflow templates, observability/recovery config and Level-2 debrief wiring.
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  ExecutionTemplateSelectionError,
  listCompatibleExecutionTemplates,
  listExecutionTemplates,
  projectWorkerTemplateSource,
  resolveConfiguredExecutionTemplateSources,
  type ResolveConfiguredExecutionTemplateSourcesOptions,
  selectExecutionTemplate,
  type UnavailableExecutionTemplateSource,
} from '@farmslot/agent-runtime';
import { resolveProjectDebriefPromptOverride, resolveTaskDebriefPrompt } from '@farmslot/handoff';
import {
  assertSourceConfiguration,
  EXECUTION_TEMPLATE_DOMAIN_LABEL_PREFIX,
  type ExecutionTemplateRunMode,
  parseProjectDebriefConfig,
  type ProjectExecutionTemplatesConfig,
  type SourceConfiguration,
  type SourceEntryRef,
  type SourceLock,
  type SourcePin,
} from '@farmslot/protocol';
import { resolveSourceBinding } from '@farmslot/slot-config';
import {
  sourceLockSelectionChange,
  SourceMaterializer,
  type SourceVolume,
} from '@farmslot/slot-config/sources';

import type { DoctorCheck, DoctorSection } from './doctor.js';

export type PackParityArea = 'templates' | 'observability' | 'self-improvement';

export interface PackParityFinding {
  area: PackParityArea;
  /** Pack-relative file or project.json key that is missing or invalid. */
  item: string;
  message: string;
}

/** A dispatch the pack's execution-template catalog cannot resolve without an exact id. */
export interface PackTemplateAmbiguity {
  flow: string;
  runMode: ExecutionTemplateRunMode;
  /** Absent when the ambiguity holds on every platform. */
  platform?: string;
  templateIds: string[];
}

export interface PackParityReport {
  project: string;
  /**
   * Flows whose implicit dispatch fails as ambiguous: more than one general template and
   * no matching `execution_templates.defaults` rule. Each one blocks that dispatch.
   */
  templateAmbiguities: PackTemplateAmbiguity[];
  /** Configured template sources doctor could not read, so their templates were not evaluated. */
  unavailableTemplateSources: Array<UnavailableExecutionTemplateSource & { error?: string }>;
  /** Present for a source-bound pack: the verified source copy that was evaluated. */
  source?: SourceEntryRef & { commit: string; lockDigest: string };
  /** Number of baseline items checked. */
  checked: number;
  /** Percentage of baseline items present, 0-100. */
  score: number;
  findings: PackParityFinding[];
}

interface TemplateRequirement {
  item: string;
  /** Any one of these pack-relative files satisfies the requirement. */
  anyOf: string[];
}

const WORKFLOW_TEMPLATES: readonly TemplateRequirement[] = [
  {
    item: 'templates/worker/dev-interactive.md',
    anyOf: ['templates/worker/dev-interactive.md', 'templates/worker/dev.md'],
  },
  { item: 'templates/worker/review.md', anyOf: ['templates/worker/review.md'] },
  { item: 'templates/worker/review-fix.md', anyOf: ['templates/worker/review-fix.md'] },
  { item: 'templates/worker/ci-fix.md', anyOf: ['templates/worker/ci-fix.md'] },
  { item: 'templates/worker/pr-complete.md', anyOf: ['templates/worker/pr-complete.md'] },
];

const OBSERVABILITY_SECTIONS = [
  'monitoring',
  'auto_recovery',
  'evidence_prefilter',
  'worker_terminal',
] as const;

const LEARNINGS_FILE = 'learnings/LEARNINGS.md';

function isRegularFile(path: string): boolean {
  return existsSync(path) && lstatSync(path).isFile();
}

function debriefFindings(projectDir: string, projectJson: Record<string, unknown>) {
  const findings: PackParityFinding[] = [];
  const finding = (item: string, message: string) =>
    findings.push({ area: 'self-improvement', item, message });
  let debrief: ReturnType<typeof parseProjectDebriefConfig>;
  try {
    debrief = parseProjectDebriefConfig(projectJson.debrief, 'project.json');
  } catch (error) {
    // An invalid block is a parity finding to report, not a reason to stop the audit.
    const message = error instanceof Error ? error.message : String(error);
    finding('debrief.prompt_file', message);
    finding('debrief.ask_on_clean', message);
    return findings;
  }
  if (!debrief?.promptFile) {
    finding('debrief.prompt_file', 'no Level-2 debrief prompt (set "templates/debrief.md")');
  } else {
    try {
      // The production read: confined to the pack, no symlinked component, size-capped, nonempty.
      resolveTaskDebriefPrompt(
        resolveProjectDebriefPromptOverride({ projectDir, projectPromptFile: debrief.promptFile }),
      );
    } catch (error) {
      // A prompt the resolver refuses would fail the run's debrief; report it as a finding.
      const message = error instanceof Error ? error.message : String(error);
      finding(debrief.promptFile, `debrief.prompt_file ${debrief.promptFile}: ${message}`);
    }
  }
  if (debrief?.askOnClean !== true) {
    finding('debrief.ask_on_clean', 'clean runs skip the debrief (set ask_on_clean: true)');
  }
  return findings;
}

/** The modes a dispatch resolves a template for without naming one. */
const IMPLICIT_RUN_MODES: readonly ExecutionTemplateRunMode[] = ['autonomous', 'interactive'];
/** Stands for a platform no template names: only `*` templates are compatible with it. */
const ANY_OTHER_PLATFORM = '*';

/** Resolves a configured source bound to a source entry, from a verified materialization. */
export type PackSourceBindingResolver =
  ResolveConfiguredExecutionTemplateSourcesOptions['resolveSourceBinding'];

/**
 * Replay the gateway's implicit selection for every flow and run mode of a pack that uses an
 * execution-template catalog, over the same sources (the pack's worker templates plus its
 * configured sources, source-bound ones through `resolveSourceBinding`). Template-folder packs
 * pick the flow's default file and cannot be ambiguous.
 */
function templateAmbiguities(
  projectDir: string,
  project: string,
  projectJson: Record<string, unknown>,
  resolveSourceBinding: PackSourceBindingResolver,
): Pick<PackParityReport, 'templateAmbiguities' | 'unavailableTemplateSources'> {
  const config = projectJson.execution_templates as ProjectExecutionTemplatesConfig | undefined;
  if (config === undefined) return { templateAmbiguities: [], unavailableTemplateSources: [] };
  // One source at a time: a binding that throws (say, a removed verified entry) costs only
  // that source, which is reported, and the rest of the catalog is still evaluated.
  const configured: PackParityReport['unavailableTemplateSources'] = [];
  const sources = [projectWorkerTemplateSource(project, join(projectDir, 'templates'))];
  for (const source of config.sources ?? []) {
    try {
      const resolved = resolveConfiguredExecutionTemplateSources(
        { sources: [source] },
        { projectPackRoot: projectDir, ...(resolveSourceBinding ? { resolveSourceBinding } : {}) },
      );
      sources.push(...resolved.sources);
      configured.push(...resolved.unavailable);
    } catch (error) {
      configured.push({
        id: source.id,
        reason: 'invalid-root',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const entries = listExecutionTemplates({ sources, includeShadowed: false });
  const ambiguities: PackTemplateAmbiguity[] = [];
  for (const flow of [...new Set(entries.map((entry) => entry.flow))].sort()) {
    const named = entries
      .filter((entry) => entry.flow === flow)
      .flatMap((entry) => entry.platforms)
      .filter((platform) => platform !== ANY_OTHER_PLATFORM);
    for (const platform of [ANY_OTHER_PLATFORM, ...[...new Set(named)].sort()]) {
      for (const runMode of IMPLICIT_RUN_MODES) {
        try {
          selectExecutionTemplate({ sources, flow, platform, runMode, defaults: config.defaults });
        } catch (error) {
          // Only ambiguity is this check's finding; other refusals have their own diagnostics.
          if (!(error instanceof ExecutionTemplateSelectionError)) throw error;
          if (error.code !== 'ambiguous') continue;
          const templateIds = listCompatibleExecutionTemplates({ sources, flow, platform })
            .filter(
              (entry) =>
                !entry.labels.some((label) =>
                  label.startsWith(EXECUTION_TEMPLATE_DOMAIN_LABEL_PREFIX),
                ),
            )
            .map((entry) => entry.id)
            .sort();
          ambiguities.push({
            flow,
            runMode,
            ...(platform !== ANY_OTHER_PLATFORM ? { platform } : {}),
            templateIds,
          });
        }
      }
    }
  }
  return { templateAmbiguities: ambiguities, unavailableTemplateSources: configured };
}

/** Baseline items checked per pack: templates, observability sections, debrief + learnings. */
const BASELINE_ITEMS = WORKFLOW_TEMPLATES.length + OBSERVABILITY_SECTIONS.length + 3;

/** Evaluate one pack directory (`projects/<name>`). Throws when project.json cannot be read. */
export function evaluatePackParity(
  projectDir: string,
  project: string,
  resolveSourceBinding?: PackSourceBindingResolver,
): PackParityReport {
  const parsed: unknown = JSON.parse(readFileSync(join(projectDir, 'project.json'), 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('project.json must be a JSON object');
  }
  const projectJson = parsed as Record<string, unknown>;
  const findings: PackParityFinding[] = [];
  for (const template of WORKFLOW_TEMPLATES) {
    if (!template.anyOf.some((file) => isRegularFile(join(projectDir, file)))) {
      findings.push({
        area: 'templates',
        item: template.item,
        message: `missing ${template.anyOf.join(' or ')}`,
      });
    }
  }
  for (const key of OBSERVABILITY_SECTIONS) {
    const value = projectJson[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      findings.push({ area: 'observability', item: key, message: `project.json has no ${key}` });
    }
  }
  findings.push(...debriefFindings(projectDir, projectJson));
  if (!isRegularFile(join(projectDir, LEARNINGS_FILE))) {
    findings.push({
      area: 'self-improvement',
      item: LEARNINGS_FILE,
      message: `no curated ${LEARNINGS_FILE}`,
    });
  }
  return {
    project,
    ...templateAmbiguities(projectDir, project, projectJson, resolveSourceBinding),
    checked: BASELINE_ITEMS,
    score: Math.round(((BASELINE_ITEMS - findings.length) / BASELINE_ITEMS) * 100),
    findings,
  };
}

/** The declaration `sources.json` holds; an absent file is a legacy farm with no bound packs. */
function readSourceConfiguration(sourcesConfigFile: string): SourceConfiguration | undefined {
  let raw: string;
  try {
    raw = readFileSync(sourcesConfigFile, 'utf8');
  } catch (error) {
    // No declaration file is the legacy farm: every pack is read from the projects directory.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const configuration: unknown = JSON.parse(raw);
  assertSourceConfiguration(configuration);
  return configuration;
}

/** Where the gateway's source authority keeps its state, and how to check its volumes. */
export interface PackSourceInputs {
  /** `sources.json`: which packs are bound to a source checkout. */
  configFile: string;
  /** The gateway's source state root (`state.sources`): `authority.json` and `gateway/`. */
  stateRoot: string;
  /** Read-only volume check; the gateway's own by default. */
  volume?: SourceVolume;
}

/** The authority's persisted selection: current locks keyed by context, and its pins. */
interface AuthorityResolutionSummary {
  status?: string;
  commit?: string;
  generation?: number;
  error?: string;
}

interface AuthoritySelection {
  locks: Record<string, SourceLock>;
  pins: SourcePin[];
  pinRevision: number;
  records: Record<string, { resolution?: AuthorityResolutionSummary }>;
}

function readAuthoritySelection(stateRoot: string): AuthoritySelection | undefined {
  let raw: string;
  try {
    raw = readFileSync(join(stateRoot, 'authority.json'), 'utf8');
  } catch (error) {
    // The gateway has not opened its source authority yet: nothing is selected.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const state = JSON.parse(raw) as Partial<{
    schemaVersion: number;
    locks: Record<string, SourceLock>;
    pins: Record<string, SourcePin>;
    pinRevision: number;
    records: Record<string, { resolution?: AuthorityResolutionSummary }>;
  }>;
  if (state.schemaVersion !== 1 || !state.locks || typeof state.locks !== 'object')
    throw new Error(`Unsupported source authority state in ${stateRoot}`);
  return {
    locks: state.locks,
    pins: Object.values(state.pins ?? {}),
    pinRevision: state.pinRevision ?? 0,
    records: state.records && typeof state.records === 'object' ? state.records : {},
  };
}

/**
 * The authority's current lock for a pack: its persisted `{project}` lock, only while that
 * lock still matches the declaration, pins and binding. Otherwise the reason it does not.
 */
function currentPackLock(
  project: string,
  binding: SourceEntryRef,
  configuration: SourceConfiguration,
  selection: AuthoritySelection | undefined,
): SourceLock | string {
  if (!selection) return 'the gateway has not opened its source authority';
  const lock = selection.locks[JSON.stringify({ project })];
  if (!lock) return `the gateway has not locked ${binding.sourceId}/${binding.entry}`;
  const bound = lock.packBindings[project];
  if (bound?.sourceId !== binding.sourceId || bound.entry !== binding.entry)
    return 'its pack binding changed since the gateway last locked it';
  const change = sourceLockSelectionChange(
    lock,
    configuration,
    selection.pins,
    selection.pinRevision,
  );
  if (change) return `the gateway's lock is out of date (${change})`;
  const currentResolution = selection.records[binding.sourceId]?.resolution;
  if (currentResolution) {
    if (
      currentResolution.error ||
      (currentResolution.status &&
        currentResolution.status !== 'resolved' &&
        currentResolution.status !== 'ready')
    ) {
      return `the gateway's current resolution for ${binding.sourceId} is not ready (${currentResolution.error ?? currentResolution.status})`;
    }
    const lockedEntry = lock.entries.find((entry) => entry.sourceId === binding.sourceId);
    if (
      currentResolution.commit &&
      lockedEntry?.commit &&
      currentResolution.commit !== lockedEntry.commit
    ) {
      return `the gateway's lock is behind the authority's resolved commit for ${binding.sourceId}`;
    }
  }
  return lock;
}

function reportCheck(report: PackParityReport, where?: string): DoctorCheck {
  const gaps = report.findings.map((f) => f.item);
  const suffix = where ? ` (${where})` : '';
  return {
    name: report.project,
    ok: true,
    ...(gaps.length > 0 ? { warn: true } : {}),
    detail:
      (gaps.length > 0 ? `${report.score}% parity; missing ${gaps.join(', ')}` : '100% parity') +
      suffix,
    ...(gaps.length > 0
      ? { hint: 'add the missing templates/config; see projects/farmslot-farm for the baseline' }
      : {}),
  };
}

/**
 * A failing check per pack whose catalog leaves an implicit dispatch ambiguous, and a warning
 * when configured sources could not be read, since their templates were not evaluated.
 */
function templateAmbiguityChecks(report: PackParityReport): DoctorCheck[] {
  const checks: DoctorCheck[] = report.unavailableTemplateSources.length
    ? [
        {
          name: `${report.project} execution template sources`,
          ok: true,
          warn: true,
          detail: `not evaluated for ambiguity: ${report.unavailableTemplateSources
            .map(
              (source) =>
                `${source.id} (${source.reason}${source.error ? `: ${source.error}` : ''})`,
            )
            .join(', ')}`,
        },
      ]
    : [];
  if (report.templateAmbiguities.length === 0) return checks;
  const where = (ambiguity: PackTemplateAmbiguity) =>
    [ambiguity.runMode, ambiguity.platform].filter(Boolean).join(', ');
  return [
    ...checks,
    {
      name: `${report.project} execution templates`,
      ok: false,
      detail: report.templateAmbiguities
        .map(
          (ambiguity) =>
            `flow ${ambiguity.flow} (${where(ambiguity)}) is ambiguous between ${ambiguity.templateIds.join(', ')}`,
        )
        .join('; '),
      hint: `add an execution_templates.defaults rule per flow and run mode to projects/${report.project}/project.json, e.g. {"when":{"flow":"${report.templateAmbiguities[0]!.flow}","runMode":"${report.templateAmbiguities[0]!.runMode}"},"templateId":"${report.templateAmbiguities[0]!.templateIds[0]}"}`,
    },
  ];
}

/**
 * Evaluate each pack `sources.json` binds from the gateway's current, verified copy. It
 * reads one authority file and only the current locks' receipts, and checks each distinct
 * protected tree once. Returns the bound packs so the local scan skips same-named directories.
 */
async function sourceBoundParity(
  sources: PackSourceInputs,
  checks: DoctorCheck[],
  reports: PackParityReport[],
): Promise<Record<string, SourceEntryRef>> {
  let configuration: SourceConfiguration | undefined;
  try {
    configuration = readSourceConfiguration(sources.configFile);
  } catch (error) {
    // Advisory: an unreadable declaration is reported, local packs still scan.
    const message = error instanceof Error ? error.message : String(error);
    checks.push({
      name: 'sources',
      ok: true,
      warn: true,
      detail: `cannot read sources: ${message}`,
    });
    return {};
  }
  if (!configuration) return {};
  let selection: AuthoritySelection | undefined;
  try {
    selection = readAuthoritySelection(sources.stateRoot);
  } catch (error) {
    // Preserve declared bindings so local shadow directories are never evaluated as source-bound packs.
    const message = error instanceof Error ? error.message : String(error);
    checks.push({
      name: 'sources',
      ok: true,
      warn: true,
      detail: `cannot read source authority: ${message}`,
    });
    return configuration.packs;
  }
  const bound = Object.entries(configuration.packs).sort(([a], [b]) => a.localeCompare(b));
  const locks = new Map(
    bound.map(([project, binding]) => [
      project,
      currentPackLock(project, binding, configuration, selection),
    ]),
  );
  const current = [...locks.values()].filter(
    (lock): lock is SourceLock => typeof lock !== 'string',
  );
  const verified = await new SourceMaterializer(
    'gateway',
    join(sources.stateRoot, 'gateway'),
    undefined,
    sources.volume,
  ).verifyEach(current);
  for (const [project, binding] of bound) {
    const notEvaluated = (reason: string) =>
      checks.push({
        name: project,
        ok: true,
        warn: true,
        detail: `source-bound to ${binding.sourceId}/${binding.entry}; parity not evaluated: ${reason}`,
      });
    const lock = locks.get(project);
    if (!lock || typeof lock === 'string') {
      notEvaluated(lock ?? 'no lock');
      continue;
    }
    const materialization = verified.get(lock.digest);
    if (!materialization || materialization instanceof Error) {
      notEvaluated(materialization?.message ?? 'not verified');
      continue;
    }
    let report: PackParityReport;
    let root: ReturnType<typeof resolveSourceBinding>;
    try {
      root = resolveSourceBinding(binding, materialization);
      // Its configured sources resolve through the same verified materialization dispatch uses.
      report = evaluatePackParity(root.root, project, (selection) =>
        resolveSourceBinding(selection, materialization),
      );
    } catch (error) {
      // Advisory: a verified copy whose pack cannot be read is reported with its reason.
      notEvaluated(error instanceof Error ? error.message : String(error));
      continue;
    }
    report = {
      ...report,
      source: { ...binding, commit: root.commit, lockDigest: root.lockDigest },
    };
    reports.push(report);
    checks.push(reportCheck(report, `source ${binding.sourceId}@${root.commit.slice(0, 12)}`));
    checks.push(...templateAmbiguityChecks(report));
  }
  return configuration.packs;
}

/**
 * Doctor section: one advisory check per pack, warning (never failing) on parity gaps, plus a
 * failing check for a pack whose execution templates leave an implicit dispatch ambiguous.
 * A pack `sources.json` binds to a source checkout is evaluated from the gateway's verified
 * materialization of it, not a same-named directory under `projectsDir`; when no verified
 * copy exists the check says why.
 */
export async function packParitySection(
  projectsDir: string,
  sources?: PackSourceInputs,
): Promise<{
  section: DoctorSection;
  reports: PackParityReport[];
}> {
  const title = 'Pack parity';
  const checks: DoctorCheck[] = [];
  const reports: PackParityReport[] = [];
  const sourceBoundPacks = sources ? await sourceBoundParity(sources, checks, reports) : {};
  const advisory = (detail: string) => ({
    section: { title, checks: [...checks, { name: 'projects', ok: true, warn: true, detail }] },
    reports,
  });
  if (!existsSync(projectsDir)) {
    if (Object.keys(sourceBoundPacks).length > 0) return { section: { title, checks }, reports };
    return advisory(`${projectsDir} not found`);
  }
  let entries: Dirent[];
  try {
    entries = readdirSync(projectsDir, { withFileTypes: true });
  } catch (error) {
    // Discovery is advisory too: an unreadable projects root must not abort the doctor report.
    const message = error instanceof Error ? error.message : String(error);
    return advisory(`cannot read ${projectsDir}: ${message}`);
  }
  const projects = entries
    .filter(
      (entry) =>
        !entry.name.startsWith('.') &&
        !Object.hasOwn(sourceBoundPacks, entry.name) &&
        entry.isDirectory() &&
        existsSync(join(projectsDir, entry.name, 'project.json')),
    )
    .map((entry) => entry.name)
    .sort();
  for (const project of projects) {
    let report: PackParityReport;
    try {
      report = evaluatePackParity(join(projectsDir, project), project);
    } catch (error) {
      // Legacy packs stay fail-open: an unreadable project.json is shown, not fatal.
      checks.push({
        name: project,
        ok: true,
        warn: true,
        detail: `project.json unreadable: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    reports.push(report);
    checks.push(reportCheck(report), ...templateAmbiguityChecks(report));
  }
  if (projects.length === 0 && Object.keys(sourceBoundPacks).length === 0) {
    checks.push({ name: 'projects', ok: true, detail: `no packs in ${projectsDir}` });
  }
  return { section: { title, checks }, reports };
}
