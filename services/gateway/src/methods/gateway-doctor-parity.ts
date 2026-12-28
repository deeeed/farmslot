// The `node-parity` doctor section: every connected node carries the same baseline setup.
import os from 'node:os';
import path from 'node:path';

import {
  type GatewayDoctorCheck,
  type GatewayDoctorSection,
  nodeDeployCommand,
  nodeParityActionRefusal,
  type NodeParityFix,
  type NodeParityFixAction,
  type PoolConfig,
} from '@farmslot/protocol';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';

import type {
  NodeParityFacts,
  NodeParityRequest,
} from '../../../../scripts/lib/node-parity-probe.mjs';
import { loadProjectVars, loadSlotVars, type SlotVars } from '../core/config.js';
import { shellQuote } from '../core/tmux.js';
import { getAllNodes, getNode } from '../fleet/machine-registry.js';
import { nodeExecArgv } from '../fleet/node-rpc.js';
import { gatewayBuild } from '../fleet/peer-versions.js';
import { loadPoolConfigs } from '../fleet/state.js';
import { loadNodeProgram, runNodeProgram } from '../host-services/node-program.js';
import {
  probeProviderRoots,
  type ProviderRootProbe,
  providerRootRequests,
} from '../host-services/provider-roots.js';
import { nativeSessionManager } from '../runners/native/manager.js';

import {
  buildShaChecks,
  captureStreamChecks,
  gatewayNativeHostChecks,
  nativeHostSkewChecks,
  providerRootChecks,
  slotlessNodeChecks,
  workerCliChecks,
} from './gateway-doctor-deploy-parity.js';

const PROBE_TIMEOUT_MS = 30_000;
const ANSWER_TIMEOUT_MS = 10_000;
const probeProgram = loadNodeProgram(
  new URL('../../../../scripts/lib/node-parity-probe.mjs', import.meta.url),
);

export interface NodeParityReport {
  machine: string;
  /** SSH destination, `user@host` when the pool names a user. */
  host: string;
  skillsDir?: string;
  /** What `nodes.deploy` needs to update this node, or why it cannot. */
  deploy: { instance: 'dev' | 'prod' } | { refusal: string };
  facts?: NodeParityFacts;
  /** Its pool config has no slots, so it has no slot setup to compare; it answered a command. */
  slotless?: boolean;
  error?: string;
  /** The farm home the node reports, for its deploy command. */
  home?: string;
  /** The gateway URL the node dials. */
  gatewayUrl?: string;
  /** The build the connected node reported, and how it relates to the gateway's. */
  build?: {
    buildSha?: string;
    freshnessReason?: string;
    /** The detached native host still runs code from before the node's last deploy. */
    nativeHostSkew?: boolean;
    nativeHostRuntimeVersion?: string;
  };
  /** The recipe provider roots its projects load from, as read on the node (doctor only). */
  providers?: ProviderRootProbe[];
  /** Why those roots could not be read. */
  providerError?: string;
}

interface ParityItem {
  id: string;
  label: string;
  /** Null when the node does not have it. */
  value: (facts: NodeParityFacts) => string | null;
  /** The command or step shown to the operator. */
  fix: (node: NodeParityReport, baseline?: NodeParityReport) => string;
  /** The same repair as typed data, or the reason an operator has to do it. */
  action: (node: NodeParityReport, baseline: NodeParityReport) => NodeParityFixAction | string;
}

const ssh = (node: NodeParityReport, command: string, flags = '') =>
  `ssh ${flags}${node.host} ${shellQuote(command)}`;

/** Quotes a path for a remote shell, which still has to expand a leading `~`. */
const remotePath = (value: string) =>
  value.startsWith('~/') ? `~/${shellQuote(value.slice(2))}` : shellQuote(value);

/** Copies a home-relative file between nodes over SSH, so its content is never printed. */
const copyFile = (file: string, secret: boolean): Pick<ParityItem, 'fix' | 'action'> => ({
  fix: (node, baseline) => {
    const dir = file.slice(0, file.lastIndexOf('/'));
    const source = baseline?.host ?? '<node that has it>';
    return `${ssh(node, `mkdir -p ${secret ? '-m 700 ' : ''}~/${dir}`)} && scp -3p ${source}:${file} ${node.host}:${file}`;
  },
  action: (node, baseline) => ({
    kind: 'copy-file',
    machine: node.machine,
    sourceHost: baseline.host,
    targetHost: node.host,
    relativePath: file,
    secret,
  }),
});

function skillsAction(
  node: NodeParityReport,
  baseline: NodeParityReport,
): NodeParityFixAction | string {
  const source = baseline.facts?.skills;
  if (!node.skillsDir) return 'METAMASK_SKILLS_DIR is not configured for this machine';
  if (node.facts?.skills?.dirty) return 'the Skills checkout has local changes';
  if (!source || !baseline.skillsDir || source.dirty)
    return `the baseline checkout on ${baseline.machine} has local changes`;
  const clone = !node.facts?.skills;
  // The target would resolve a loopback name to itself.
  if (clone && isLoopbackHost(baseline.host.replace(/^.*@/, '')))
    return `${node.machine} cannot clone from ${baseline.host}, a loopback address`;
  return {
    kind: 'skills-sync',
    machine: node.machine,
    targetHost: node.host,
    skillsDir: node.skillsDir,
    baselineHost: baseline.host,
    baselineDir: baseline.skillsDir,
    sha: source.sha,
    clone,
  };
}

function runtimeItems(name: string): ParityItem[] {
  return [
    {
      id: `node:${name}`,
      label: `${name} Node version`,
      value: (facts) => facts.runtimes[name]?.version ?? null,
      fix: (node, baseline) => {
        const version = baseline?.facts?.runtimes[name]?.version?.replace(/^v/, '');
        return `${ssh(node, `asdf install nodejs ${version ?? '<version>'}`)}, then point ${name} at it in pool/${node.machine}.json`;
      },
      action: () => 'changing a Node version also needs a pool config change',
    },
    {
      id: `yarn:${name}`,
      label: `${name} Corepack yarn shim`,
      value: (facts) => (facts.runtimes[name]?.yarnShim ? 'present' : null),
      fix: (node) =>
        ssh(
          node,
          `corepack enable --install-directory ${remotePath(node.facts?.runtimes[name]?.bin ?? `<${name}>`)} yarn`,
        ),
      action: (node) => {
        const runtime = node.facts?.runtimes[name];
        if (!runtime?.version) return `${name} has no working Node on this machine`;
        return {
          kind: 'corepack-enable',
          machine: node.machine,
          targetHost: node.host,
          binDir: runtime.bin,
        };
      },
    },
  ];
}

const FIXED_ITEMS: ParityItem[] = [
  {
    id: 'litellm-key',
    label: 'LITELLM_API_KEY',
    value: (facts) => facts.litellmKey,
    ...copyFile('.config/litellm/api-key', true),
  },
  {
    id: 'models-json',
    label: 'Pi models.json',
    value: (facts) => facts.modelsJson,
    ...copyFile('.pi/agent/models.json', false),
  },
  {
    id: 'skills',
    label: 'METAMASK_SKILLS_DIR checkout',
    value: ({ skills }) => skills && `${skills.sha.slice(0, 12)}${skills.dirty ? ' (dirty)' : ''}`,
    fix: (node, baseline) => {
      const dir = node.skillsDir;
      if (!dir) return `set METAMASK_SKILLS_DIR in pool/${node.machine}.json`;
      const at = remotePath(dir);
      if (!node.facts?.skills)
        return ssh(
          node,
          `git clone ${shellQuote(`${baseline?.host ?? '<host>'}:${baseline?.skillsDir ?? dir}`)} ${at}`,
        );
      if (node.facts.skills.dirty)
        return `${ssh(node, `git -C ${at} status --short`)}, then commit or remove those changes`;
      const sha = baseline?.facts?.skills?.sha ?? '<sha>';
      return ssh(node, `git -C ${at} fetch origin && git -C ${at} checkout ${sha}`);
    },
    action: skillsAction,
  },
  {
    id: 'capture-helper',
    label: 'capture-helper version',
    value: (facts) => facts.captureHelper,
    fix: (node) => nodeDeployCommand(node.machine),
    action: ({ machine, deploy }) =>
      'refusal' in deploy
        ? deploy.refusal
        : { kind: 'node-deploy', machine, instance: deploy.instance },
  },
  {
    id: 'claude-auth',
    label: 'Claude CLI sign-in',
    value: (facts) => (facts.claudeLoggedIn ? 'signed in' : null),
    fix: (node) => ssh(node, 'claude auth login', '-t '),
    action: () => 'signing in to Claude is interactive',
  },
];

/**
 * The value most nodes have; the first node in machine order wins a tie. `majority` is true when
 * more than half of the nodes that have a value have this one.
 */
function baselineValue(values: (string | null)[]): { value?: string; majority: boolean } {
  const counts = new Map<string, number>();
  for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  const [first] = [...counts].sort((left, right) => right[1] - left[1]);
  const present = values.filter(Boolean).length;
  return { value: first?.[0], majority: first !== undefined && first[1] * 2 > present };
}

function parityFix(
  item: ParityItem,
  node: NodeParityReport,
  baseline: NodeParityReport,
  detail: string,
  contested: boolean,
): NodeParityFix {
  const base = { machine: node.machine, detail, hint: item.fix(node, baseline) };
  const action = item.action(node, baseline);
  if (typeof action === 'string') return { ...base, manualReason: action };
  // With no majority nothing says which value is right, so none is copied or overwritten:
  // copying one to a node that has none would give it the majority on the next run.
  if (contested) return { ...base, manualReason: 'nodes disagree and no value has a majority' };
  const refusal = nodeParityActionRefusal(action);
  return refusal ? { ...base, manualReason: refusal } : { ...base, action };
}

function parityCheck(item: ParityItem, nodes: NodeParityReport[]): GatewayDoctorCheck {
  const { id, label } = item;
  const values = nodes.map((node) => item.value(node.facts!));
  const { value: expected, majority } = baselineValue(values);
  if (!expected)
    return {
      id,
      label,
      ok: true,
      warn: true,
      detail: 'not set up on any connected node',
      hint: item.fix(nodes[0]!),
    };
  const baseline = nodes[values.indexOf(expected)]!;
  const off = nodes.flatMap((node, index) =>
    values[index] === expected ? [] : [{ node, value: values[index] }],
  );
  if (!off.length) return { id, label, ok: true, detail: `${expected} on ${nodes.length} node(s)` };
  const found = ({ node, value }: (typeof off)[number]) => `${node.machine}: ${value ?? 'missing'}`;
  const fixes = off.map((entry) =>
    parityFix(item, entry.node, baseline, `expected ${expected}; ${found(entry)}`, !majority),
  );
  return {
    id,
    label,
    ok: false,
    detail: `expected ${expected}; ${off.map(found).join(', ')}`,
    hint: fixes.map(({ hint }) => hint).join('\n'),
    fixes,
  };
}

/** Compare the probed nodes; a node that could not be probed is its own failure. */
export function nodeParityChecks(reports: NodeParityReport[]): GatewayDoctorCheck[] {
  const nodes = reports.filter((report) => report.facts);
  const names = (pick: (facts: NodeParityFacts) => object) => [
    ...new Set(nodes.flatMap((node) => Object.keys(pick(node.facts!)))),
  ];
  const items = [
    ...names((facts) => facts.runtimes)
      .sort()
      .flatMap(runtimeItems),
    ...names((facts) => facts.tokens)
      .sort()
      .map(
        (name): ParityItem => ({
          id: `token:${name}`,
          label: name,
          value: (facts) => facts.tokens[name] ?? null,
          ...copyFile(`.config/key-rotation/${name}`, true),
        }),
      ),
    ...FIXED_ITEMS,
  ];
  return [
    ...reports.flatMap(({ machine, error }) => {
      if (error === undefined) return [];
      const hint = `check the node log, then run: ${nodeDeployCommand(machine)}`;
      const fixes = [
        { machine, detail: error, hint, manualReason: 'the node could not be checked' },
      ];
      return [
        {
          id: `probe:${machine}`,
          label: `${machine} probe`,
          ok: false,
          detail: error,
          hint,
          fixes,
        },
      ];
    }),
    ...(nodes.length ? items.map((item) => parityCheck(item, nodes)) : []),
  ];
}

/** deploy-node.sh refuses another machine without its token file, and picks the home by instance. */
export function nodeDeployTarget(
  machine: string,
  home: string | undefined,
  self = { hostname: os.hostname(), home: os.homedir() },
): NodeParityReport['deploy'] {
  if (machine !== self.hostname.split('.')[0])
    return {
      refusal: "deploying to another machine needs --node-token-file with that node's token",
    };
  const instances = { farmslot: 'prod', 'farmslot-dev': 'dev' } as const;
  for (const [name, instance] of Object.entries(instances))
    if (home === path.join(self.home, `.${name}`)) return { instance };
  return { refusal: 'the node does not run from the default dev or prod farm home' };
}

/** The recipe provider roots of the projects a machine's dispatchable slots run. */
async function readProviderRoots(
  vars: SlotVars,
  slots: PoolConfig['slots'],
): Promise<Pick<NodeParityReport, 'providers' | 'providerError'>> {
  const projects = new Set(
    slots
      .filter(({ enabled, mode }) => enabled !== false && mode !== 'disabled')
      .flatMap(({ project }) => project || []),
  );
  const loaded = await Promise.allSettled(
    [...projects].sort().map(async (name) => (await loadProjectVars(name)).projectJson.recipe),
  );
  const declared = loaded.flatMap((result) =>
    result.status === 'fulfilled' ? result.value?.provider : [],
  );
  // What cannot be read hides neither the other providers nor the node's other facts; it is its own check.
  const errors = loaded.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  let providers: ProviderRootProbe[] = [];
  try {
    providers = await probeProviderRoots(vars, providerRootRequests(declared, vars.machineEnv));
  } catch (error) {
    errors.push(error);
  }
  const reasons = errors.map((error) => (error instanceof Error ? error.message : String(error)));
  return { providers, ...(reasons.length ? { providerError: reasons.join(' | ') } : {}) };
}

/** A node without slots has no slot setup to read, but it still has to answer a command. */
async function assertNodeAnswers(machine: string): Promise<void> {
  // One attempt: a silent node must fail on its own before the doctor's caller gives up on them all.
  const { exitCode, stderr } = await nodeExecArgv(machine, ['/bin/sh', '-c', ':'], '/', {
    timeout: ANSWER_TIMEOUT_MS,
    noRetry: true,
  });
  if (exitCode !== 0)
    throw new Error(`${machine} cannot run commands (exit ${exitCode}): ${stderr.trim()}`);
}

/**
 * Probe every connected node, or only these `machines`. `providers` also reads the recipe provider
 * roots of each node's projects; only the doctor asks for them.
 */
export async function probeConnectedNodes(
  machines?: readonly string[],
  options: { providers?: boolean } = {},
): Promise<NodeParityReport[]> {
  const pools = await loadPoolConfigs();
  const nodes = getAllNodes()
    .filter((node) => !machines || machines.includes(node.machine))
    .sort((left, right) => left.machine.localeCompare(right.machine));
  return Promise.all(
    nodes.map(async ({ machine, farmPaths, ...node }): Promise<NodeParityReport> => {
      const machinePools = pools.filter((pool) => pool.machine === machine);
      const slots = machinePools.flatMap((pool) => pool.slots);
      const deploy = nodeDeployTarget(machine, farmPaths?.home);
      const { buildSha, freshnessReason, nativeHostSkew, nativeHostRuntimeVersion } = node;
      const known = {
        home: farmPaths?.home,
        gatewayUrl: getNode(machine)?.gatewayUrl,
        build: { buildSha, freshnessReason, nativeHostSkew, nativeHostRuntimeVersion },
      };
      let report: NodeParityReport = { machine, host: machine, deploy, ...known };
      // Without a pool config it may be a slotted node that connected under another name.
      if (!machinePools.length) return { ...report, error: 'no pool config names this machine' };
      try {
        if (!slots[0]) {
          await assertNodeAnswers(machine);
          return { ...report, slotless: true };
        }
        const vars = await loadSlotVars(slots[0].id);
        const env = vars.machineEnv ?? {};
        const skillsDir = env.METAMASK_SKILLS_DIR;
        report = { machine, host: vars.sshTarget || vars.host, skillsDir, deploy, ...known };
        const request: NodeParityRequest = {
          nodeBins: Object.fromEntries(
            Object.entries(env).filter(([name]) => /(^|_)NODE\d*_BIN$/.test(name)),
          ),
          skillsDir,
          nodeRoot: farmPaths?.code.node,
        };
        // The helper is the node service's own, read inside that service from its environment. The
        // other facts keep the environment slot commands see (a login shell, or here the gateway's).
        const timeout = PROBE_TIMEOUT_MS;
        const helperRequest = { ...request, captureHelperOnly: true };
        type HelperFact = Pick<NodeParityFacts, 'captureHelper'>;
        const [facts, { captureHelper }, providerRoots] = await Promise.all([
          runNodeProgram<Omit<NodeParityFacts, 'captureHelper'>>(vars, probeProgram, request, {
            timeout,
          }),
          runNodeProgram<HelperFact>(vars, probeProgram, helperRequest, {
            timeout,
            inNodeService: true,
          }),
          options.providers ? readProviderRoots(vars, slots) : {},
        ]);
        return {
          ...report,
          facts: { ...facts, captureHelper },
          ...providerRoots,
        };
      } catch (error) {
        // One unreachable or misconfigured node must not hide the others; its failure is reported as a check.
        return { ...report, error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
}

export async function nodeParitySection(
  probe: () => Promise<NodeParityReport[]> = () =>
    probeConnectedNodes(undefined, { providers: true }),
  gateway: { buildSha?: string } = gatewayBuild,
): Promise<GatewayDoctorSection> {
  const reports = await probe();
  const gatewayHost = gatewayNativeHostChecks(os.hostname().split('.')[0]!, () =>
    nativeSessionManager.metadata(),
  );
  return {
    id: 'node-parity',
    label: 'Node parity',
    machines: reports.map(({ machine }) => machine),
    checks: [
      ...(reports.length
        ? [
            ...nodeParityChecks(reports),
            ...slotlessNodeChecks(reports),
            ...providerRootChecks(reports),
            ...buildShaChecks(reports, gateway),
            ...workerCliChecks(reports),
            ...nativeHostSkewChecks(reports),
            ...captureStreamChecks(reports),
          ]
        : [
            {
              id: 'node-parity',
              label: 'Nodes',
              ok: true,
              warn: true,
              detail: 'no node connected',
            },
          ]),
      ...gatewayHost,
    ],
  };
}
