import type { Command } from 'commander';

import type {
  GatewayDoctorParams,
  GatewayDoctorResult,
  GatewayDoctorSection,
  NodeDeployResult,
} from '@farmslot/protocol';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';

import { bold, dim, green, red, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter, isMachineMode, okEnvelope } from '../envelope.js';
import type { DoctorSection } from '../onboarding/doctor.js';
import {
  NODE_FRESHNESS_TIMEOUT_MS,
  readCliRevisionSection,
} from '../onboarding/doctor-node-freshness.js';
import type { OutputContext } from '../output.js';
import { withProgress } from '../progress.js';

import type { NodeFixReport } from './doctor-nodes-fix.js';

const NODE_PARITY_TIMEOUT_MS = 60_000;
/** Longer than the gateway's own limit on a deploy, so its answer arrives. */
const NODE_DEPLOY_TIMEOUT_MS = 150_000;
const RECONNECT_TIMEOUT_MS = 90_000;

export function writeDoctorSections(output: OutputContext, sections: DoctorSection[]): void {
  for (const section of sections) {
    output.write(`${bold(section.title)}\n`);
    for (const check of section.checks) {
      const mark = !check.ok ? red('[FAIL]') : check.warn ? yellow('[WARN]') : green('[OK]');
      output.write(`  ${mark} ${check.name}${check.detail ? dim(`  ${check.detail}`) : ''}\n`);
      if ((!check.ok || check.warn) && check.hint)
        for (const fix of check.hint.split('\n')) output.write(`         ${dim(`fix: ${fix}`)}\n`);
    }
  }
}

export function writeDoctorVerdict(
  output: OutputContext,
  ok: boolean,
  passed: string,
  failed: string,
  warned = false,
): void {
  const verdict = !ok ? red(failed) : warned ? yellow(`${passed} (with warnings)`) : green(passed);
  output.write(`\n${verdict}\n`);
}

export function nodeParityOptions(command: Command): Command {
  return command
    .option('--nodes', 'Compare the setup of every node connected to the gateway')
    .option('--machine <name>', 'With --nodes: report and fix this node only')
    .option('--dry-run', 'With --nodes --fix: print the plan and change nothing')
    .option('--yes', 'With --nodes --fix: do not ask before running the plan')
    .option(
      '--deploy-gateway',
      'With --nodes --fix: also run `farmslot gateway deploy` after the node fixes',
    );
}

interface NodeParityFlags {
  nodes?: boolean;
  fix?: boolean;
  machine?: string;
  dryRun?: boolean;
  yes?: boolean;
  deployGateway?: boolean;
}

const FIX_FLAGS = { dryRun: '--dry-run', yes: '--yes', deployGateway: '--deploy-gateway' };
const NODE_FLAGS = ['nodes', 'fix', 'machine', ...Object.keys(FIX_FLAGS)];

const usage = (message: string, userAction: string) =>
  Object.assign(new Error(message), { code: 'USAGE_ERROR', userAction });

function assertNodeFlags(cmd: Command, flags: NodeParityFlags, output: OutputContext): void {
  const given = Object.keys(cmd.opts()).filter((name) => cmd.getOptionValueSource(name) === 'cli');
  if (!flags.nodes)
    throw usage(
      '--machine, --dry-run, --yes and --deploy-gateway require --nodes.',
      'rerun as `farmslot doctor --nodes --fix`, or drop those flags to check a checkout',
    );
  if (cmd.args.length || given.some((name) => !NODE_FLAGS.includes(name)))
    throw usage(
      '--nodes checks the connected nodes; run it without a checkout or project options.',
      'use only --fix, --dry-run, --yes, --machine, --deploy-gateway and --json with --nodes',
    );
  if (flags.machine === '')
    throw usage('--machine is empty.', 'pass a node name, or drop --machine to cover every node');
  const stray = Object.entries(FIX_FLAGS).find(([name]) => given.includes(name));
  if (stray && !flags.fix)
    throw usage(`${stray[1]} requires --fix.`, `rerun as \`farmslot doctor --nodes --fix\``);
  const interactive = !isMachineMode(output) && Boolean(process.stdin.isTTY);
  if (flags.fix && !flags.yes && !flags.dryRun && !interactive)
    throw Object.assign(new Error('--fix asks before changing nodes, which needs a terminal.'), {
      code: 'CONFIRMATION_REQUIRED',
      userAction: 'preview with --dry-run, then rerun with --yes',
    });
}

function reportSections({ label, checks }: Pick<GatewayDoctorSection, 'label' | 'checks'>) {
  return [
    {
      title: label,
      checks: checks.map(({ label: name, ok, warn, detail, hint }) => ({
        name,
        ok,
        warn,
        detail,
        hint,
      })),
    },
  ];
}

function writeFixReport(output: OutputContext, label: string, report: NodeFixReport): void {
  const { before, after, dryRun, cancelled, applied, failed } = report;
  if (after) writeDoctorSections(output, reportSections({ label, checks: after.checks }));
  const ran = applied.length + failed.length > 0;
  if (ran) {
    output.write(`\nApplied ${applied.length}, failed ${failed.length}\n`);
    output.write(
      after
        ? `Failing checks: ${before.summary.fail} before, ${after.summary.fail} after\n`
        : `Could not compare the nodes again: ${report.recheckError}\n`,
    );
    for (const { machine, hint, check, reason } of report.remaining)
      output.write(`  ${yellow('todo')} ${machine}: ${check} (${reason})\n       ${dim(hint)}\n`);
  }
  const failure = cancelled
    ? 'cancelled; nothing was changed'
    : dryRun
      ? 'nodes differ; nothing was changed'
      : after?.summary.fail === 0
        ? 'nodes match, but the gateway deploy failed'
        : 'nodes differ';
  const warned = (after ?? before).checks.some(({ warn }) => warn);
  writeDoctorVerdict(output, report.ok, 'nodes match', failure, warned);
}

async function runNodeFix(
  cmd: Command,
  output: OutputContext,
  flags: NodeParityFlags,
): Promise<void> {
  const fixes = await import('./doctor-nodes-fix.js');
  const { parityView } = await import('./doctor-nodes-plan.js');
  const { client, target } = resolveContext(cmd, { timeout: NODE_DEPLOY_TIMEOUT_MS });
  const url = new URL(target.url);
  const gatewayIsLocal = isLoopbackHost(url.hostname);
  const port = Number(url.port) || (url.protocol === 'wss:' ? 443 : 80);
  const instance =
    flags.deployGateway && gatewayIsLocal ? await fixes.gatewayInstanceOn(port) : null;
  // `gateway deploy` acts on an installed service, which must be the gateway being asked here.
  if (flags.deployGateway && !instance)
    throw usage(
      `--deploy-gateway needs an installed gateway service of this machine, and ${url.host} is not one.`,
      'run this on the gateway host against its service, or drop --deploy-gateway',
    );
  const machine = isMachineMode(output);
  const report = await fixes.fixNodes(
    {
      dryRun: Boolean(flags.dryRun),
      yes: Boolean(flags.yes),
      deployGateway: instance,
      gatewayIsLocal,
      machine: flags.machine,
    },
    {
      inspect: async () =>
        parityView(ownChecks(await nodeParitySection(cmd, output), flags.machine), flags.machine),
      run: fixes.runProcess,
      deployNode: (params) => client.call<NodeDeployResult>('nodes.deploy', params),
      deployGateway: fixes.runGatewayDeploy,
      confirm: fixes.confirmOnTerminal,
      // stdout carries only the envelope in machine mode.
      say: machine ? () => {} : (text) => output.write(text),
      settle: { timeoutMs: RECONNECT_TIMEOUT_MS, intervalMs: 3_000 },
    },
  );
  if (machine) {
    const envelope = okEnvelope('doctor', report);
    output.writeJson(report.ok ? envelope : { ...envelope, exitCode: 1 });
  } else writeFixReport(output, 'Node parity', report);
  if (!report.ok) process.exitCode = 1;
}

/** The gateway's `node-parity` section. */
async function nodeParitySection(
  cmd: Command,
  output: OutputContext,
): Promise<GatewayDoctorSection> {
  const { client } = resolveContext(cmd, { timeout: NODE_PARITY_TIMEOUT_MS });
  const params: GatewayDoctorParams = { sectionId: 'node-parity' };
  const result = await withProgress(
    'Comparing nodes',
    () => client.call<GatewayDoctorResult>('gateway.doctor', params),
    !isMachineMode(output),
  );
  const section = result.sections.find(({ id }) => id === 'node-parity');
  if (!section) throw new Error('The gateway did not return its node-parity section.');
  return section;
}

/** Checks about one node each, which name it in their id. */
const NODE_CHECKS = [
  'native-host-skew:',
  'gateway-native-host:',
  'capture-stream:',
  'computer-use:',
  'worker-cli:',
  'slotless:',
];

/** A report about one machine leaves out such checks of the others. */
function ownChecks(section: GatewayDoctorSection, machine?: string): GatewayDoctorSection {
  if (machine === undefined) return section;
  const checks = section.checks.filter(({ id }) => {
    const prefix = NODE_CHECKS.find((check) => id.startsWith(check));
    return prefix === undefined || id === `${prefix}${machine}`;
  });
  return { ...section, checks };
}

async function machineView(section: GatewayDoctorSection, machine: string) {
  const { assertMachineCovered, parityView } = await import('./doctor-nodes-plan.js');
  const view = parityView(ownChecks(section, machine), machine);
  assertMachineCovered(view, machine);
  return view;
}

async function renderNodeParity(
  cmd: Command,
  output: OutputContext,
  machine: string | undefined,
): Promise<void> {
  const section = await nodeParitySection(cmd, output);
  const shown = machine ? await machineView(section, machine) : section;
  const { client } = resolveContext(cmd, { timeout: NODE_FRESHNESS_TIMEOUT_MS });
  const sections = [...reportSections(shown), await readCliRevisionSection(client)];
  const ok = shown.checks.every((check) => check.ok);
  if (isMachineMode(output)) {
    const envelope = okEnvelope('doctor', { ok, sections });
    output.writeJson(ok ? envelope : { ...envelope, exitCode: 1 });
  } else {
    writeDoctorSections(output, sections);
    const warned = sections.some(({ checks }) => checks.some(({ warn }) => warn));
    writeDoctorVerdict(output, ok, 'nodes match', 'nodes differ', warned);
  }
  if (!ok) process.exitCode = 1;
}

/**
 * `farmslot doctor --nodes`: the gateway's `node-parity` section, and with --fix its repairs;
 * exits 1 when a node differs. False when the command line asks for another kind of doctor.
 */
export async function handledNodeParity(cmd: Command, output: OutputContext): Promise<boolean> {
  const flags = cmd.opts<NodeParityFlags>();
  const asked = [flags.nodes, flags.machine, flags.dryRun, flags.yes, flags.deployGateway];
  if (asked.every((flag) => flag === undefined)) return false;
  try {
    assertNodeFlags(cmd, flags, output);
    await (flags.fix
      ? runNodeFix(cmd, output, flags)
      : renderNodeParity(cmd, output, flags.machine));
  } catch (error) {
    createEmitter(output, cmd).fail(error);
  }
  return true;
}
