import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Command } from 'commander';

import { readBuildProvenance } from '@farmslot/agent-runtime/build-provenance';
import { RUNTIME_VERSION } from '@farmslot/agent-runtime/version';
import {
  type BuildAncestry,
  classifyNodeFreshness,
  describeBuild,
  type GatewayBuildFacts,
  type GatewayDoctorParams,
  type GatewayDoctorResult,
  type GatewayDoctorSection,
  nodeDeployCommand,
  type NodeDeployResult,
  nodesListGateway,
  type NodesListResult,
  PROTOCOL_VERSION,
} from '@farmslot/protocol';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';

import { bold, dim, green, red, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter, isMachineMode, okEnvelope } from '../envelope.js';
import type { DoctorCheck, DoctorSection } from '../onboarding/doctor.js';
import { listNodesWithin, NODE_FRESHNESS_TIMEOUT_MS } from '../onboarding/doctor-node-freshness.js';
import { localDeployMachine } from '../onboarding/init.js';
import type { OutputContext } from '../output.js';
import { withProgress } from '../progress.js';

import type { NodeFixReport } from './doctor-nodes-fix.js';

const NODE_PARITY_TIMEOUT_MS = 60_000;
/** Longer than the gateway's own limit on a deploy, so its answer arrives. */
const NODE_DEPLOY_TIMEOUT_MS = 150_000;
const RECONNECT_TIMEOUT_MS = 90_000;

/** The install root of this CLI: a source checkout, or the snapshot deploy-node.sh installed. */
const CLI_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

export interface LocalCliBuild extends GatewayBuildFacts {
  /** Set when the CLI runs from a git checkout, which a CLI deploy does not update. */
  checkout?: string;
}

/** The build of the CLI installed at `root`. A snapshot's `builtAt` is when it was installed. */
export function localCliBuild(root = CLI_ROOT): LocalCliBuild {
  const releases = { protocolVersion: PROTOCOL_VERSION, runtimeVersion: RUNTIME_VERSION };
  const deployed = join(root, 'DEPLOYED-REVISION.json');
  if (existsSync(deployed)) {
    const { sha } = JSON.parse(readFileSync(deployed, 'utf8')) as { sha?: string };
    return { ...releases, buildSha: sha, builtAt: statSync(deployed).mtime.toISOString() };
  }
  if (!existsSync(join(root, '.git'))) return releases;
  return {
    ...releases,
    ...readBuildProvenance(new URL('../../package.json', import.meta.url).href),
    checkout: root,
  };
}

/**
 * How the CLI's build relates to the gateway's, from the first of `repos` whose history has both.
 * Without one, a snapshot installed before the gateway's commit or build existed is older.
 */
export function cliBuildAncestry(
  cli: LocalCliBuild,
  gateway: GatewayBuildFacts,
  repos: readonly string[],
): BuildAncestry {
  const { buildSha: cliSha, builtAt: installedAt = '' } = cli;
  const { buildSha: gatewaySha, builtAt: gatewayBuiltAt = '' } = gateway;
  if (!cliSha || !gatewaySha) return 'unknown';
  for (const repo of repos) {
    const [older, newer] = [
      [cliSha, gatewaySha],
      [gatewaySha, cliSha],
    ].map(
      (pair) =>
        spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', ...pair], {
          stdio: 'ignore',
          timeout: 5_000,
        }).status,
    );
    if (older === 0) return 'ancestor';
    if (newer === 0) return 'descendant';
    if (older === 1 && newer === 1) return 'diverged';
  }
  if (cli.checkout) return 'unknown';
  return Date.parse(installedAt) < Date.parse(gatewayBuiltAt) ? 'ancestor' : 'unknown';
}

/** WARN when this CLI is older than the gateway, or differs from it in an order nobody can tell. */
export function cliRevisionCheck(
  result: NodesListResult,
  cli: LocalCliBuild,
  machine: string,
  repos: readonly string[],
  now = Date.now(),
): DoctorCheck {
  const name = 'farmslot CLI revision';
  // A gateway that reports no build is compared through this machine's node.
  const node = result.nodes.find((entry) => entry.machine === machine);
  const throughNode = !result.gatewayBuildSha && node?.buildSha !== undefined;
  const peer: GatewayBuildFacts = throughNode ? node : nodesListGateway(result);
  const { freshness } = classifyNodeFreshness({
    node: cli,
    gateway: peer,
    ancestry: () => cliBuildAncestry(cli, peer, repos),
  });
  const side = (facts: GatewayBuildFacts) =>
    `${describeBuild(facts, now) ?? 'unknown build'}, protocol ${facts.protocolVersion ?? '?'}, runtime ${facts.runtimeVersion ?? '?'}`;
  const peerName = throughNode ? `node ${machine}` : 'gateway';
  const builds = `CLI ${side(cli)}; ${peerName} ${side(peer)}`;
  const unordered =
    freshness === 'unknown' &&
    cli.buildSha !== undefined &&
    peer.buildSha !== undefined &&
    cli.buildSha !== peer.buildSha;
  if (freshness !== 'behind' && !unordered)
    return { name, ok: true, detail: `${freshness} · ${builds}` };
  return {
    name,
    ok: true,
    warn: true,
    detail: unordered
      ? `differs from the ${peerName}, and which is newer is unknown (${builds})`
      : `behind the ${peerName} (${builds})`,
    hint: cli.checkout
      ? `update the checkout this CLI runs from: ${cli.checkout}`
      : `run: ${nodeDeployCommand(machine)} --cli-only`,
  };
}

/** This CLI against the gateway the command targets. Advisory: it never fails the doctor. */
export async function cliRevisionSections(cmd: Command): Promise<DoctorSection[]> {
  if (process.env.FARMSLOT_MINIMAL) return [];
  let result: NodesListResult;
  try {
    result = await listNodesWithin(
      resolveContext(cmd, { timeout: NODE_FRESHNESS_TIMEOUT_MS }).client,
    );
  } catch {
    // Offline, unauthenticated or misconfigured: the Gateways section already reports why.
    return [];
  }
  const repos = [CLI_ROOT, process.cwd()];
  const check = cliRevisionCheck(result, localCliBuild(), localDeployMachine(), repos);
  return [{ title: 'Farmslot CLI', checks: [check] }];
}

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
): void {
  output.write(ok ? `\n${green(passed)}\n` : `\n${red(failed)}\n`);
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
  writeDoctorVerdict(output, report.ok, 'nodes match', failure);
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
      inspect: async () => parityView(await nodeParitySection(cmd, output), flags.machine),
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

async function machineView(section: GatewayDoctorSection, machine: string) {
  const { assertMachineCovered, parityView } = await import('./doctor-nodes-plan.js');
  const view = parityView(section, machine);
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
  const sections = [...reportSections(shown), ...(await cliRevisionSections(cmd))];
  const ok = shown.checks.every((check) => check.ok);
  if (isMachineMode(output)) {
    const envelope = okEnvelope('doctor', { ok, sections });
    output.writeJson(ok ? envelope : { ...envelope, exitCode: 1 });
  } else {
    writeDoctorSections(output, sections);
    writeDoctorVerdict(output, ok, 'nodes match', 'nodes differ');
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
