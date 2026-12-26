import type { Command } from 'commander';

import {
  type DispatchInheritedAcceptance,
  type DispatchPressureAdmissionMode,
  type DispatchPreviewResult,
  type DispatchQueueListResult,
  type PressureAdmissionDecision,
  type PressureAdmissionGetResult,
  type PressureAdmissionSetEnabledResult,
  renderQaDeltaPolicy,
} from '@farmslot/protocol';

import { bold, cyan, dim, green, red, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { withProgress } from '../progress.js';

import { addQaOptions, buildQaDispatchParams } from './qa-options.js';
import {
  buildReviewDispatchParams,
  buildValidationRunParams,
  executeRunCreate,
  NO_PIPELINE_REVIEW_OPTION,
  type RunCreateCliOptions,
  runWizardDispatch,
} from './run.js';

const DISPATCH_MODES = new Set(['interactive', 'autonomous', 'validation']);

/**
 * Render the backend-owned pressure admission decision. The CLI prints the
 * decision verbatim: sustained sample evidence, attributed causes, rejection
 * reason, refresh state, and the exact override syntax. It never re-derives
 * thresholds client-side.
 */
/**
 * Operator-facing view of the dispatch pressure switch.
 *
 * The env override WINS over the durable state, so it is what decides whether
 * dispatches are gated. Rendering only the stored flag told an operator
 * "DISABLED" while their dispatches were in fact being refused.
 */
export function renderAdmissionControl(state: {
  enabled: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  envOverride?: DispatchPressureAdmissionMode;
}): string[] {
  const effective = state.envOverride ? state.envOverride === 'refuse' : state.enabled;
  return [
    `${bold('Pressure admission')}: ${effective ? green('enforcing') : red('DISABLED')}`,
    state.envOverride
      ? `  Source: FARMSLOT_DISPATCH_PRESSURE_ADMISSION=${state.envOverride} on the gateway process (overrides the stored setting)`
      : `  Source: stored gateway setting`,
    state.envOverride
      ? `  Stored setting: ${state.enabled ? 'enabled' : 'disabled'} (not in effect)`
      : '',
    state.updatedAt
      ? `  Last change: ${state.updatedAt} by ${state.updatedBy ?? 'unknown'}`
      : `  Last change: never (gateway default: off)`,
    effective
      ? ''
      : `  ${yellow('Dispatches are NOT pressure-gated. Sampling, history, and charts continue.')}`,
  ].filter(Boolean);
}

/** A pr-complete run is held to its parent's original criteria; say so before launch. */
export function renderInheritedAcceptance(inherited: DispatchInheritedAcceptance): string[] {
  const from = `run ${inherited.fromRunId.slice(0, 8)}`;
  if (inherited.unavailable)
    return [
      `  ${yellow('Acceptance:')} inherited from ${from}, unreadable: ${inherited.unavailable}`,
    ];
  return [
    `  ${yellow('Acceptance:')} ${inherited.criteria.length} ${inherited.criteria.length === 1 ? 'criterion' : 'criteria'} inherited from ${from}; any given with this run are not used`,
    ...inherited.criteria.map(({ id, text }) => `    ${id}: ${text}`),
  ];
}

export function renderPressureAdmission(decision: PressureAdmissionDecision): string[] {
  const lines: string[] = [];
  const evidence = decision.evidence;
  const stateLabel =
    decision.outcome === 'admitted'
      ? decision.state === 'green'
        ? green(decision.state)
        : yellow(decision.state)
      : red(decision.state);
  lines.push(`  Pressure:  ${stateLabel} on ${decision.machine}`);
  if (evidence.samples.length > 0) {
    lines.push(
      `    Samples:   ${evidence.consecutiveCriticalSamples}/${evidence.requiredConsecutiveCriticalSamples} consecutive critical (newest ${evidence.latestSampleAt ?? 'unknown'})`,
    );
    for (const sample of evidence.samples.slice(-4)) {
      const load = sample.load1 !== undefined ? ` load1 ${sample.load1.toFixed(2)}` : '';
      const marker = sample.critical ? red('critical') : dim('ok');
      lines.push(
        `      ${sample.collectedAt}  cpu ${(sample.cpu * 100).toFixed(0)}% mem ${(sample.memory * 100).toFixed(0)}% disk ${(sample.disk * 100).toFixed(0)}%${load}  ${marker}`,
      );
    }
  }
  if (evidence.generation) {
    lines.push(`    Generation: ${evidence.generation}`);
  }
  if (decision.outcome === 'admitted') {
    if (decision.state === 'override' && decision.override) {
      lines.push(
        `    Override:  accepted for this dispatch only (principal ${decision.override.principalId}: ${decision.override.reason})`,
      );
    }
    return lines;
  }
  lines.push(`    Rejected:  ${red(decision.code)}: ${decision.reason}`);
  if (decision.causes.length > 0) {
    lines.push('    Causes:');
    for (const cause of decision.causes) {
      const target = cause.slotId ? ` slot ${cause.slotId}` : '';
      const cleanup = cause.cleanupEligible
        ? ''
        : dim(' (explains pressure; not a cleanup target)');
      lines.push(
        `      ${cause.process} ×${cause.processCount}  ${cause.cpuPercent.toFixed(0)}% cpu  ${(cause.rssBytes / 1073741824).toFixed(1)}GB  ${cause.classification}/${cause.confidence}${target}${cleanup}`,
      );
    }
  }
  lines.push(`    Refresh:   re-run \`farmslot dispatch preview\` for a fresh decision`);
  if (decision.overridable && evidence.generation) {
    lines.push(
      `    Override:  farmslot run create … --pressure-machine ${decision.machine} --pressure-generation '${evidence.generation}' --pressure-override-reason '<why this one dispatch is safe>'`,
    );
  }
  return lines;
}

function parseDispatchMode(value: string | undefined) {
  if (!value) return undefined;
  if (!DISPATCH_MODES.has(value)) {
    throw Object.assign(new Error(`Invalid run mode: ${value}`), {
      code: 'CLI_INVALID_OPTION_VALUE',
      userAction: 'Use --mode interactive, --mode autonomous, or --mode validation.',
    });
  }
  return value as 'interactive' | 'autonomous' | 'validation';
}

export function renderPreviewHistory(
  preview: Pick<DispatchPreviewResult['preview'], 'priorQa' | 'inheritedAcceptance'>,
): string[] {
  const { priorQa, inheritedAcceptance } = preview;
  const deltaPolicy = priorQa && renderQaDeltaPolicy(priorQa);
  return [
    ...(priorQa ? ['  Prior QA  ' + priorQa.runId + ' at ' + priorQa.headSha] : []),
    ...(deltaPolicy ? ['  QA delta  ' + deltaPolicy] : []),
    ...(inheritedAcceptance ? renderInheritedAcceptance(inheritedAcceptance) : []),
  ];
}

export function registerDispatchCommand(program: Command): void {
  const dispatch = program
    .command('dispatch')
    .description('Dispatch planning (bare `farmslot dispatch` opens the guided picker on a TTY)')
    .action(async (_: unknown, cmd: Command) => {
      const ctx = resolveContext(cmd);
      const emit = createEmitter(ctx.output, cmd);
      try {
        if (emit.machine || !process.stdin.isTTY) {
          throw Object.assign(new Error('The guided dispatch picker requires a terminal.'), {
            code: 'DISPATCH_WIZARD_REQUIRES_TTY',
            userAction:
              'Use the typed commands instead: `farmslot run create --project <p> --flow-type <f> --ticket <ref>` or `farmslot backlog dispatch <ref>`.',
          });
        }
        const opts: RunCreateCliOptions = {};
        const handled = await runWizardDispatch(ctx, opts);
        if (!handled) await executeRunCreate(ctx, emit, opts);
      } catch (err) {
        emit.fail(err);
      }
    });

  addQaOptions(
    dispatch
      .command('preview')
      .description('Preview dispatch plan')
      .requiredOption('--project <name>', 'Project name')
      .requiredOption('--flow-type <type>', 'Flow type (fix-bug, review-pr, qa, dev, pr-complete)')
      .requiredOption('--ticket <id>', 'Ticket or PR identifier')
      .option('--slot <id>', 'Specific slot ID')
      .option('--review-machine <machine>', 'Machine for a static review workspace'),
  )
    .option('--runner <name>', 'Runner override')
    .option('--model <name>', 'Model override')
    .option('--effort <effort>', 'Runner effort override')
    .option('--review-mode <mode>', 'Review mode: warm or cold')
    .option('--review-sequence <json>', 'Ordered runner/model/effort/mode review selections')
    .option('--review-context <json>', 'Repository/PR and reviewId provenance for WARM rows')
    .option(
      '--review-sequence-context <json>',
      'Lineage provenance aligned with review sequence rows',
    )
    .option('--transport <name>', 'Worker transport: tmux or native (Farmslot Chat)')
    .option('--mode <mode>', 'Run mode (interactive, autonomous, validation)')
    .option('--execution-template <id>', 'Exact execution-template id')
    .option('--domain <name>', 'Domain overlay carried by the dispatch')
    .option('--no-pipeline-review', NO_PIPELINE_REVIEW_OPTION)
    .action(async (opts: any, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await withProgress(
          'Computing dispatch plan',
          () =>
            client.call<DispatchPreviewResult>('dispatch.preview', {
              project: opts.project,
              flowType: opts.flowType,
              ticketOrPr: opts.ticket,
              slotId: opts.slot,
              ...buildReviewDispatchParams(opts),
              ...buildQaDispatchParams(opts),
              ...(opts.runner ? { runner: opts.runner } : {}),
              ...(opts.model ? { model: opts.model } : {}),
              ...(opts.effort ? { effort: opts.effort } : {}),
              ...(opts.transport ? { transport: opts.transport } : {}),
              ...(opts.mode ? { mode: parseDispatchMode(opts.mode) } : {}),
              ...(opts.executionTemplate ? { executionTemplateId: opts.executionTemplate } : {}),
              ...(opts.domain ? { domain: opts.domain } : {}),
              ...buildValidationRunParams(opts),
            }),
          !emit.machine,
        );
        if (emit.machine) {
          emit.ok(result);
        } else {
          const p = result.preview;
          output.write(
            [
              `${bold('Dispatch Preview')}`,
              p.reviewWorkspace
                ? `  Workspace: ${green(p.reviewWorkspace.machine)}`
                : `  Slot:      ${p.slotId ? green(p.slotId) : dim('(unassigned)')}`,
              `  Project:   ${p.project}`,
              `  Flow:      ${p.flowType}`,
              `  Branch:    ${p.branch || dim('(none)')}`,
              `  Runner:    ${p.runner}:${p.model}`,
              `  Task:      ${p.taskId}`,
              ...renderPreviewHistory(p),
              ...(p.domain ? [`  Domain:    ${p.domain}`] : []),
              ...(p.pipelineReview ? [`  Review:    ${dim('off (artifact-only run)')}`] : []),
              ...(p.executionTemplate
                ? [
                    `  Template:  ${green(p.executionTemplate.id)}`,
                    `  Source:    ${p.executionTemplate.sourceId}`,
                    `  Digest:    ${p.executionTemplate.sha256.slice(0, 12)}`,
                  ]
                : []),
              ...(result.pressureAdmission
                ? renderPressureAdmission(result.pressureAdmission)
                : []),
              '',
            ].join('\n'),
          );
        }
      } catch (err) {
        emit.fail(err);
        return;
      }
    });

  const admission = dispatch
    .command('pressure-admission')
    .description('Opt-in switch for sustained-pressure dispatch prevention (off by default)');

  admission
    .command('status')
    .description('Show whether pressure-based dispatch prevention is active')
    .action(async (_opts: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const state = await client.call<PressureAdmissionGetResult>(
          'dispatch.pressureAdmission.get',
          {},
        );
        if (emit.machine) emit.ok(state);
        else output.write(`${renderAdmissionControl(state).join('\n')}\n`);
      } catch (err) {
        emit.fail(err);
      }
    });

  for (const [verb, enabled] of [
    ['enable', true],
    ['disable', false],
  ] as const) {
    admission
      .command(verb)
      .description(
        enabled
          ? 'Opt in to pressure-based dispatch prevention (off by default)'
          : 'Turn off pressure rejection/override prompts (sampling and charts continue)',
      )
      .action(async (_opts: unknown, cmd: Command) => {
        const { client, output } = resolveContext(cmd);
        const emit = createEmitter(output, cmd);
        try {
          const state = await client.call<PressureAdmissionSetEnabledResult>(
            'dispatch.pressureAdmission.setEnabled',
            { enabled },
          );
          if (emit.machine) emit.ok(state);
          else output.write(`${renderAdmissionControl(state).join('\n')}\n`);
        } catch (err) {
          emit.fail(err);
        }
      });
  }

  const queue = dispatch.command('queue').description('Inspect the shared dispatch queue');

  queue
    .command('list')
    .description('List dispatch queue items')
    .action(async (_opts: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await withProgress(
          'Loading dispatch queue',
          () => client.call<DispatchQueueListResult>('dispatch.queue.list', {}),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else if (result.items.length === 0) output.write(`${dim('queue empty')}\n`);
        else {
          for (const item of result.items) {
            output.write(
              `${cyan(item.id.slice(0, 8))}  p${String(item.priority ?? '-').padEnd(3)}  ${item.project}  ${item.flowType}  ${item.ticketOrPr || item.label || '-'}\n`,
            );
          }
        }
      } catch (err) {
        emit.fail(err);
      }
    });

  // Run dispatch is intentionally handled by `farmslot run create`, where
  // `--ticket` and `--task` are peer input sources for the same run pipeline.
}
