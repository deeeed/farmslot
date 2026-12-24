// doctor-nodes-fix.ts: `farmslot doctor --nodes --fix`. Runs the planned actions one by one, then
// compares the nodes again: that second comparison decides the exit code.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { setTimeout as wait } from 'node:timers/promises';

import type { GatewayDoctorCheck, NodeDeployParams, NodeDeployResult } from '@farmslot/protocol';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { GatewayConnectionError } from '../gateway-client.js';
import { type GatewayInstance, GatewayService, systemServiceHost } from '../gateway-service.js';

import {
  assertMachineCovered,
  type ManualItem,
  type NodeFixPlan,
  type NodeParityView,
  type PlannedAction,
  planNodeFixes,
  remoteCommands,
  summarizeChecks,
} from './doctor-nodes-plan.js';

const REMOTE_TIMEOUT_MS = 10 * 60_000;
const GATEWAY_DEPLOY_TIMEOUT_MS = 20 * 60_000;

export interface ProcessResult {
  /** Null when the process did not start or was stopped. */
  exitCode: number | null;
  stderr: string;
}

export interface NodeFixDeps {
  /** Compare the nodes now. */
  inspect: () => Promise<NodeParityView>;
  run: (command: string, args: string[]) => Promise<ProcessResult>;
  deployNode: (params: NodeDeployParams) => Promise<NodeDeployResult>;
  deployGateway: (instance: GatewayInstance) => Promise<ProcessResult>;
  confirm: (question: string) => Promise<boolean>;
  /** Progress and the plan, for a person. */
  say: (text: string) => void;
  /** How long restarted nodes get to reconnect, and how often to look. */
  settle: { timeoutMs: number; intervalMs: number };
}

export interface NodeFixOptions {
  dryRun: boolean;
  yes: boolean;
  /** The installed gateway service to rebuild and restart, or null to leave it. */
  deployGateway: GatewayInstance | null;
  gatewayIsLocal: boolean;
  /** Limit the fix to this node. */
  machine?: string;
}

export interface StepResult {
  check: string;
  machine: string | null;
  kind: string;
  command: string;
  exitCode: number | null;
  error?: string;
}

interface ParityState {
  summary: NodeParityView['summary'];
  checks: GatewayDoctorCheck[];
}

export interface NodeFixReport {
  ok: boolean;
  dryRun: boolean;
  cancelled: boolean;
  plan: NodeFixPlan & { gatewayDeploy: string | null };
  applied: StepResult[];
  failed: StepResult[];
  /** Planned but not run, and items only an operator can do. */
  skipped: ManualItem[];
  before: ParityState;
  /** Null when nothing ran or the second comparison failed. */
  after: ParityState | null;
  recheckError?: string;
  remaining: ManualItem[];
}

/** Captures stderr only: a remote command's stdout is never needed and never shown. */
export function runProcess(
  command: string,
  args: string[],
  timeout = REMOTE_TIMEOUT_MS,
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    // Not spawn's `timeout`: Node clears that timer on exit only, so a program that never started
    // would keep this process alive for the whole limit.
    const limit = setTimeout(() => child.kill(), timeout);
    const settle = (result: ProcessResult) => {
      clearTimeout(limit);
      resolve(result);
    };
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => (stderr = (stderr + chunk).slice(-4_000)));
    child.on('error', (error) => settle({ exitCode: null, stderr: error.message }));
    child.on('close', (exitCode) => settle({ exitCode, stderr }));
  });
}

/** Run this same CLI's `gateway deploy`; its build output goes to stderr. */
export const runGatewayDeploy = (instance: GatewayInstance): Promise<ProcessResult> =>
  runProcess(
    process.execPath,
    [...process.execArgv, process.argv[1]!, 'gateway', 'deploy', '--instance', instance, '--json'],
    GATEWAY_DEPLOY_TIMEOUT_MS,
  );

interface ServiceProbe {
  instance: GatewayInstance;
  definition: () => { port: number } | null;
  /** Healthy, and no other process listens on any address of the port. */
  servesAll: (port: number) => Promise<boolean>;
}

/** The installed service whose own process is the gateway on `port`, or null when none is. */
export async function gatewayInstanceOn(
  port: number,
  services: ServiceProbe[] = (['prod', 'dev'] as const).map((instance) => {
    const host = systemServiceHost();
    const service = new GatewayService(host, instance, farmslotHome());
    return {
      instance,
      definition: () => service.definition(),
      servesAll: async (port: number) => {
        const installed = service.definition();
        if (!installed || (await service.notServing(installed)) !== null) return false;
        const pid = service.pid();
        return host.listeners(port).every((listener) => listener.pid === pid);
      },
    };
  }),
): Promise<GatewayInstance | null> {
  for (const service of services) {
    if (service.definition()?.port === port && (await service.servesAll(port)))
      return service.instance;
  }
  return null;
}

export async function confirmOnTerminal(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

/** The last line a tool printed, without URLs: those can carry credentials. */
const lastLine = (text: string) =>
  text
    .trim()
    .split('\n')
    .at(-1)
    ?.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .trim()
    .slice(0, 300) || 'no error output';

const exited = (command: string, exitCode: number | null) =>
  exitCode === null ? `${command} did not finish` : `${command} exited ${exitCode}`;

async function runAction(
  { action }: PlannedAction,
  deps: NodeFixDeps,
): Promise<Pick<StepResult, 'exitCode' | 'error'>> {
  if (action.kind === 'node-deploy') {
    try {
      const { success, output } = await deps.deployNode({
        machine: action.machine,
        instance: action.instance,
      });
      return success ? { exitCode: 0 } : { exitCode: 1, error: lastLine(output) };
    } catch (error) {
      // One node's failed deploy is recorded; the other actions do not depend on it.
      return { exitCode: null, error: error instanceof Error ? error.message : String(error) };
    }
  }
  for (const { command, args } of remoteCommands(action)) {
    const { exitCode, stderr } = await deps.run(command, args);
    if (exitCode === 0) continue;
    // Whatever a tool printed while handling a secret file stays unread.
    const secret = action.kind === 'copy-file' && action.secret;
    const reason = secret ? 'output withheld for a secret file' : lastLine(stderr);
    return { exitCode, error: `${exited(command, exitCode)}: ${reason}` };
  }
  return { exitCode: 0 };
}

async function applyPlan(
  plan: NodeFixReport['plan'],
  gateway: GatewayInstance | null,
  deps: NodeFixDeps,
): Promise<{ applied: StepResult[]; failed: StepResult[] }> {
  const applied: StepResult[] = [];
  const failed: StepResult[] = [];
  const record = (step: StepResult) => {
    (step.error === undefined ? applied : failed).push(step);
    const name = `${step.machine ?? 'gateway'}: ${step.check}`;
    deps.say(step.error === undefined ? `[OK] ${name}\n` : `[FAIL] ${name}  ${step.error}\n`);
  };
  for (const planned of plan.actions) {
    const { check, command, action } = planned;
    const outcome = await runAction(planned, deps);
    record({ check, machine: action.machine, kind: action.kind, command, ...outcome });
  }
  if (gateway && plan.gatewayDeploy) {
    const { exitCode, stderr } = await deps.deployGateway(gateway);
    record({
      check: 'gateway-deploy',
      machine: null,
      kind: 'gateway-deploy',
      command: plan.gatewayDeploy,
      exitCode,
      ...(exitCode === 0
        ? {}
        : { error: `${exited('gateway deploy', exitCode)}: ${lastLine(stderr)}` }),
    });
  }
  return { applied, failed };
}

/** A node compared before and missing now has not been shown to match, nor has any node without it. */
function withMissingNodes(view: NodeParityView, missing: string[]): NodeParityView {
  const reported = new Set(view.checks.map(({ id }) => id));
  const added = missing
    .filter((machine) => !reported.has(`probe:${machine}`))
    .map((machine): GatewayDoctorCheck => {
      const detail = 'the node has not come back since the fix';
      const hint = 'check the node log, then run: farmslot node status';
      const fixes = [{ machine, detail, hint, manualReason: 'the node cannot be compared' }];
      return { id: `probe:${machine}`, label: `${machine} probe`, ok: false, detail, hint, fixes };
    });
  const checks = [...added, ...view.checks];
  return { ...view, checks, summary: summarizeChecks(checks) };
}

/** Compare again, once every node compared before is back or the time for that is up. */
async function recheck(
  before: NodeParityView,
  restarted: boolean,
  deps: NodeFixDeps,
): Promise<NodeParityView> {
  const deadline = Date.now() + (restarted ? deps.settle.timeoutMs : 0);
  for (;;) {
    const late = Date.now() >= deadline;
    try {
      const view = await deps.inspect();
      const missing = before.compared.filter((machine) => !view.compared.includes(machine));
      if (late || !missing.length) return withMissingNodes(view, missing);
    } catch (error) {
      // A restarting gateway refuses or drops connections until it is back.
      if (late || !(error instanceof GatewayConnectionError)) throw error;
    }
    await wait(deps.settle.intervalMs);
  }
}

function describePlan({ actions, manual, gatewayDeploy }: NodeFixReport['plan']): string {
  const lines = [`Plan: ${actions.length + (gatewayDeploy ? 1 : 0)} action(s)\n`];
  for (const { check, action, detail, command } of actions)
    lines.push(`  ${action.machine}: ${check}  ${detail}\n      ${command}\n`);
  if (gatewayDeploy) lines.push(`  gateway: rebuild and restart\n      ${gatewayDeploy}\n`);
  return lines.join('') + describeManual('Left to you', manual);
}

export function describeManual(title: string, items: ManualItem[]): string {
  if (!items.length) return '';
  return [
    `${title}: ${items.length} item(s)\n`,
    ...items.map(
      ({ machine, check, reason, hint }) => `  ${machine}: ${check}  ${reason}\n      ${hint}\n`,
    ),
  ].join('');
}

const state = ({ summary, checks }: NodeParityView): ParityState => ({ summary, checks });

export async function fixNodes(options: NodeFixOptions, deps: NodeFixDeps): Promise<NodeFixReport> {
  const before = await deps.inspect();
  assertMachineCovered(before, options.machine);
  const planned = planNodeFixes(before.checks, options);
  const gatewayDeploy = options.deployGateway
    ? `farmslot gateway deploy --instance ${options.deployGateway}`
    : null;
  const plan = { ...planned, gatewayDeploy };
  const report: NodeFixReport = {
    ok: before.summary.fail === 0,
    dryRun: options.dryRun,
    cancelled: false,
    plan,
    applied: [],
    failed: [],
    skipped: plan.manual,
    before: state(before),
    after: null,
    remaining: plan.manual,
  };
  const count = plan.actions.length + (gatewayDeploy ? 1 : 0);
  if (count || plan.manual.length) deps.say(describePlan(plan));
  if (options.dryRun || !count) return report;
  if (!options.yes && !(await deps.confirm(`Run ${count} action(s)?`)))
    return { ...report, ok: false, cancelled: true };

  const { applied, failed } = await applyPlan(plan, options.deployGateway, deps);
  const restarted =
    gatewayDeploy !== null || plan.actions.some(({ action }) => action.kind === 'node-deploy');
  try {
    const after = await recheck(before, restarted, deps);
    const next = planNodeFixes(after.checks, options);
    // What an action was meant to repair and did not is the operator's now.
    const unrepaired = next.actions.map(({ check, action, detail, command }) => ({
      check,
      machine: action.machine,
      detail,
      reason: 'still different after the fix',
      hint: command,
    }));
    const gatewayFailed = failed.some(({ kind }) => kind === 'gateway-deploy');
    return {
      ...report,
      ok: after.summary.fail === 0 && !gatewayFailed,
      applied,
      failed,
      after: state(after),
      remaining: [...next.manual, ...unrepaired],
    };
  } catch (error) {
    // The actions did run: report them with the failed comparison instead of losing both.
    const recheckError = error instanceof Error ? error.message : String(error);
    return { ...report, ok: false, applied, failed, recheckError };
  }
}
