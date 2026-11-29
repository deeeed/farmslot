// onboarding/pack-parity.ts — advisory parity of a project pack against the Farmslot
// baseline: workflow templates, observability/recovery config and Level-2 debrief wiring.
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolveProjectDebriefPromptOverride, resolveTaskDebriefPrompt } from '@farmslot/handoff';
import {
  assertSourceConfiguration,
  parseProjectDebriefConfig,
  type SourceEntryRef,
  type SourceMaterialization,
} from '@farmslot/protocol';
import { resolveSourceBinding } from '@farmslot/slot-config';
import { SourceMaterializer, type SourceVolume } from '@farmslot/slot-config/sources';

import type { DoctorCheck, DoctorSection } from './doctor.js';

export type PackParityArea = 'templates' | 'observability' | 'self-improvement';

export interface PackParityFinding {
  area: PackParityArea;
  /** Pack-relative file or project.json key that is missing or invalid. */
  item: string;
  message: string;
}

export interface PackParityReport {
  project: string;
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

/** Baseline items checked per pack: templates, observability sections, debrief + learnings. */
const BASELINE_ITEMS = WORKFLOW_TEMPLATES.length + OBSERVABILITY_SECTIONS.length + 3;

/** Evaluate one pack directory (`projects/<name>`). Throws when project.json cannot be read. */
export function evaluatePackParity(projectDir: string, project: string): PackParityReport {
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
    checked: BASELINE_ITEMS,
    score: Math.round(((BASELINE_ITEMS - findings.length) / BASELINE_ITEMS) * 100),
    findings,
  };
}

/** Packs `sources.json` binds to a source checkout; an absent file declares none. */
function readSourceBoundPacks(sourcesConfigFile: string): Record<string, SourceEntryRef> {
  let raw: string;
  try {
    raw = readFileSync(sourcesConfigFile, 'utf8');
  } catch (error) {
    // No declaration file is the legacy farm: every pack is read from the projects directory.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const configuration: unknown = JSON.parse(raw);
  assertSourceConfiguration(configuration);
  return configuration.packs;
}

/** Where the gateway keeps its verified source materializations, and how to check them. */
export interface PackSourceInputs {
  /** `sources.json`: which packs are bound to a source checkout. */
  configFile: string;
  /** The gateway materializer root (`<state.sources>/gateway`) holding its receipts. */
  materializationRoot: string;
  /** Read-only volume check; the gateway's own by default. */
  volume?: SourceVolume;
}

function isSourceMaterialization(value: unknown): value is SourceMaterialization {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<SourceMaterialization>;
  return Boolean(
    record.lock && typeof record.lock === 'object' && record.lock.packBindings && record.roots,
  );
}

/**
 * The gateway's effective materialization for a pack: the newest farm-level lock that binds
 * the pack as declared, re-verified (receipt, read-only volume, tree digest) before use.
 */
async function verifiedPackRoot(
  project: string,
  binding: SourceEntryRef,
  inputs: PackSourceInputs,
): Promise<{ root: string; commit: string; lockDigest: string }> {
  const receipts = join(inputs.materializationRoot, 'receipts');
  let names: string[];
  try {
    names = readdirSync(receipts).filter((name) => name.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(`the gateway has no source materializations in ${receipts}`);
    throw error;
  }
  const candidates = names
    .map((name) => JSON.parse(readFileSync(join(receipts, name), 'utf8')) as unknown)
    .filter(isSourceMaterialization)
    .map((stored) => stored.lock)
    .filter(
      (lock) =>
        lock.context.project === project &&
        !lock.context.runId &&
        !lock.context.nodeId &&
        lock.packBindings[project]?.sourceId === binding.sourceId &&
        lock.packBindings[project]?.entry === binding.entry,
    )
    .sort(
      (a, b) =>
        b.declarationRevision - a.declarationRevision ||
        b.pinRevision - a.pinRevision ||
        b.generation - a.generation,
    );
  const [lock] = candidates;
  if (!lock)
    throw new Error(`the gateway has not materialized ${binding.sourceId}/${binding.entry}`);
  const materializer = new SourceMaterializer(
    'gateway',
    inputs.materializationRoot,
    undefined,
    inputs.volume,
  );
  const verified = await materializer.verify(lock);
  const bound = resolveSourceBinding(binding, verified);
  return { root: bound.root, commit: bound.commit, lockDigest: bound.lockDigest };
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
 * Evaluate each pack `sources.json` binds, from the gateway's verified copy. Returns the
 * bound packs so the local scan skips same-named directories the gateway does not run.
 */
async function sourceBoundParity(
  sources: PackSourceInputs,
  checks: DoctorCheck[],
  reports: PackParityReport[],
): Promise<Record<string, SourceEntryRef>> {
  let sourceBoundPacks: Record<string, SourceEntryRef>;
  try {
    sourceBoundPacks = readSourceBoundPacks(sources.configFile);
  } catch (error) {
    // Advisory: an unreadable declaration is reported and the local packs are still scanned.
    const message = error instanceof Error ? error.message : String(error);
    checks.push({
      name: 'sources',
      ok: true,
      warn: true,
      detail: `cannot read ${sources.configFile}: ${message}`,
    });
    return {};
  }
  for (const [project, binding] of Object.entries(sourceBoundPacks).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    let source: Awaited<ReturnType<typeof verifiedPackRoot>>;
    let report: PackParityReport;
    try {
      source = await verifiedPackRoot(project, binding, sources);
      report = evaluatePackParity(source.root, project);
    } catch (error) {
      // Advisory: an unverifiable or unreadable source copy is reported with its reason.
      const message = error instanceof Error ? error.message : String(error);
      checks.push({
        name: project,
        ok: true,
        warn: true,
        detail: `source-bound to ${binding.sourceId}/${binding.entry}; parity not evaluated: ${message}`,
      });
      continue;
    }
    report = {
      ...report,
      source: { ...binding, commit: source.commit, lockDigest: source.lockDigest },
    };
    reports.push(report);
    checks.push(reportCheck(report, `source ${binding.sourceId}@${source.commit.slice(0, 12)}`));
  }
  return sourceBoundPacks;
}

/**
 * Advisory doctor section: one check per pack, warning (never failing) on parity gaps.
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
    checks.push(reportCheck(report));
  }
  if (projects.length === 0 && Object.keys(sourceBoundPacks).length === 0) {
    checks.push({ name: 'projects', ok: true, detail: `no packs in ${projectsDir}` });
  }
  return { section: { title, checks }, reports };
}
