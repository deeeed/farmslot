import type { Command } from 'commander';

import {
  Methods,
  type ProjectIntegrationCapabilityId,
  type ProjectIntegrationCapabilityStatus,
  type ProjectIntegrationLevel,
  type ProjectIntegrationMaturity,
  type ProjectIntegrationMaturityResult,
} from '@farmslot/protocol';

import { bold, boldGreen, cyan, dim, green, red, stripAnsi, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { withProgress } from '../progress.js';

interface ProjectMaturityCliOptions {
  project?: string;
}

const CAPABILITY_COLUMNS: ReadonlyArray<{
  id: ProjectIntegrationCapabilityId;
  header: string;
}> = [
  { id: 'hooks-slots', header: 'HOOKS' },
  { id: 'recipes', header: 'RECIPES' },
  { id: 'templates-gate', header: 'TEMPLATES' },
  { id: 'debrief-retros', header: 'DEBRIEF' },
  { id: 'learnings', header: 'LEARNINGS' },
  { id: 'skills-docs', header: 'SKILLS' },
];

function formatLevel(level: ProjectIntegrationLevel, label: string): string {
  if (level >= 5) return boldGreen(label);
  if (level >= 4) return green(label);
  if (level >= 3) return cyan(label);
  if (level >= 2) return yellow(label);
  return red(label);
}

function formatCapabilityStatus(status: ProjectIntegrationCapabilityStatus | undefined): string {
  switch (status) {
    case 'ready':
      return green('✓ ready');
    case 'partial':
      return yellow('◐ partial');
    case 'missing':
      return red('✗ miss');
    case 'unknown':
      return dim('· remote');
    default:
      return dim('-');
  }
}

function padVisible(text: string, width: number): string {
  const visibleLength = stripAnsi(text).length;
  return visibleLength >= width ? text : `${text}${' '.repeat(width - visibleLength)}`;
}

function formatSlotsCell(project: ProjectIntegrationMaturity): string {
  if (project.boundSlots === 0) return red('0');
  if (project.enabledSlots < project.boundSlots) {
    return `${project.enabledSlots}/${project.boundSlots}`;
  }
  return String(project.boundSlots);
}

export function formatProjectMaturityReport(result: ProjectIntegrationMaturityResult): string {
  const lines: string[] = [];
  if (result.projects.length === 0) {
    lines.push('No registered projects found.');
    return `${lines.join('\n')}\n`;
  }

  const levelSummary = (['L5', 'L4', 'L3', 'L2', 'L1'] as const)
    .filter((key) => result.summary.byLevel[key] > 0)
    .map((key) => `${key}:${result.summary.byLevel[key]}`)
    .join('  ');

  lines.push(
    `${bold('Farm Integration Maturity')}  ${dim(`(${result.summary.totalProjects} project(s)${levelSummary ? ` · ${levelSummary}` : ''})`)}`,
  );
  lines.push('');

  const headers = ['PROJECT', 'LEVEL', 'SLOTS', ...CAPABILITY_COLUMNS.map((col) => col.header)];
  const rows = result.projects.map((project) => {
    const statusById = new Map(project.checks.map((check) => [check.id, check.status]));
    return [
      bold(project.project),
      formatLevel(project.level, project.levelLabel),
      formatSlotsCell(project),
      ...CAPABILITY_COLUMNS.map((col) => formatCapabilityStatus(statusById.get(col.id))),
    ];
  });

  const widths = headers.map((header, idx) =>
    Math.max(header.length, ...rows.map((row) => stripAnsi(row[idx] ?? '').length)),
  );

  lines.push(headers.map((header, idx) => dim(padVisible(header, widths[idx]!))).join('  '));
  lines.push(widths.map((width) => dim('─'.repeat(width))).join('  '));
  for (const row of rows) {
    lines.push(row.map((cell, idx) => padVisible(cell, widths[idx]!)).join('  '));
  }

  const projectsWithFollowups = result.projects.filter(
    (project) => project.packError || project.nextSteps.length > 0,
  );
  if (projectsWithFollowups.length > 0) {
    lines.push('');
    lines.push(bold('Next steps'));
    for (const project of projectsWithFollowups) {
      lines.push(`  ${bold(project.project)} ${dim(`(${project.levelLabel})`)}`);
      if (project.packError) {
        lines.push(`    ${red('!')} Pack error: ${project.packError}`);
      }
      for (const step of project.nextSteps) {
        lines.push(`    ${cyan('→')} ${step}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

export async function runProjectMaturityCommand(
  opts: ProjectMaturityCliOptions,
  cmd: Command,
  deps: {
    resolveContext?: (cmd: Command) => Pick<ReturnType<typeof resolveContext>, 'client' | 'output'>;
  } = {},
): Promise<void> {
  const { client, output } = (deps.resolveContext ?? resolveContext)(cmd);
  const emit = createEmitter(output, cmd);
  try {
    const params = opts.project ? { project: opts.project } : {};
    const result = await withProgress(
      'Inspecting farm integration maturity',
      () =>
        client.call<ProjectIntegrationMaturityResult>(Methods.PROJECT_INTEGRATION_STATUS, params),
      !emit.machine,
    );
    if (emit.machine) {
      emit.ok(result);
    } else {
      output.write(formatProjectMaturityReport(result));
    }
  } catch (err) {
    emit.fail(err);
  }
}

export function registerProjectMaturitySubcommand(project: Command): void {
  project
    .command('maturity')
    .description('Show live L1-L5 integration maturity and capability readiness per farm')
    .option('--project <name>', 'Inspect a single registered project')
    .action(async (opts: ProjectMaturityCliOptions, cmd: Command) => {
      await runProjectMaturityCommand(opts, cmd);
    });
}
