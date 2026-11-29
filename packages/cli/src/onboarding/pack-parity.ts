// onboarding/pack-parity.ts — advisory parity of a project pack against the Farmslot
// baseline: workflow templates, observability/recovery config and Level-2 debrief wiring.
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseProjectDebriefConfig } from '@farmslot/protocol';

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
    const promptPath = join(projectDir, debrief.promptFile);
    if (!isRegularFile(promptPath)) {
      finding(debrief.promptFile, `debrief.prompt_file ${debrief.promptFile} is not a file`);
    } else if (!readFileSync(promptPath, 'utf8').trim()) {
      finding(debrief.promptFile, `debrief prompt ${debrief.promptFile} is empty`);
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

/** Advisory doctor section: one check per pack, warning (never failing) on parity gaps. */
export function packParitySection(projectsDir: string): {
  section: DoctorSection;
  reports: PackParityReport[];
} {
  const title = 'Pack parity';
  if (!existsSync(projectsDir)) {
    return {
      section: {
        title,
        checks: [{ name: 'projects', ok: true, warn: true, detail: `${projectsDir} not found` }],
      },
      reports: [],
    };
  }
  const projects = readdirSync(projectsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        !entry.name.startsWith('.') &&
        entry.isDirectory() &&
        existsSync(join(projectsDir, entry.name, 'project.json')),
    )
    .map((entry) => entry.name)
    .sort();
  const checks: DoctorCheck[] = [];
  const reports: PackParityReport[] = [];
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
    const gaps = report.findings.map((f) => f.item);
    checks.push({
      name: project,
      ok: true,
      ...(gaps.length > 0 ? { warn: true } : {}),
      detail:
        gaps.length > 0 ? `${report.score}% parity; missing ${gaps.join(', ')}` : '100% parity',
      ...(gaps.length > 0
        ? { hint: 'add the missing templates/config; see projects/farmslot-farm for the baseline' }
        : {}),
    });
  }
  if (checks.length === 0) {
    checks.push({ name: 'projects', ok: true, detail: `no packs in ${projectsDir}` });
  }
  return { section: { title, checks }, reports };
}
