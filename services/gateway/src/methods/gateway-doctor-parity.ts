// The `node-parity` doctor section: every connected node carries the same baseline setup.
import {
  type GatewayDoctorCheck,
  type GatewayDoctorSection,
  nodeDeployCommand,
} from '@farmslot/protocol';

import type {
  NodeParityFacts,
  NodeParityRequest,
} from '../../../../scripts/lib/node-parity-probe.mjs';
import { loadSlotVars } from '../core/config.js';
import { shellQuote } from '../core/tmux.js';
import { getAllNodes } from '../fleet/machine-registry.js';
import { loadPoolConfigs } from '../fleet/state.js';
import { loadNodeProgram, runNodeProgram } from '../host-services/node-program.js';

const PROBE_TIMEOUT_MS = 30_000;
const probeProgram = loadNodeProgram(
  new URL('../../../../scripts/lib/node-parity-probe.mjs', import.meta.url),
);

export interface NodeParityReport {
  machine: string;
  /** SSH destination, `user@host` when the pool names a user. */
  host: string;
  skillsDir?: string;
  facts?: NodeParityFacts;
  error?: string;
}

interface ParityItem {
  id: string;
  label: string;
  /** Null when the node does not have it. */
  value: (facts: NodeParityFacts) => string | null;
  fix: (node: NodeParityReport, baseline?: NodeParityReport) => string;
}

const ssh = (node: NodeParityReport, command: string, flags = '') =>
  `ssh ${flags}${node.host} ${shellQuote(command)}`;

/** Quotes a path for a remote shell, which still has to expand a leading `~`. */
const remotePath = (value: string) =>
  value.startsWith('~/') ? `~/${shellQuote(value.slice(2))}` : shellQuote(value);

/** Copies a home-relative file between nodes over SSH, so its content is never printed. */
const copyFile = (file: string, secret: boolean) => {
  return (node: NodeParityReport, baseline?: NodeParityReport) => {
    const dir = file.slice(0, file.lastIndexOf('/'));
    const source = baseline?.host ?? '<node that has it>';
    return `${ssh(node, `mkdir -p ${secret ? '-m 700 ' : ''}~/${dir}`)} && scp -3p ${source}:${file} ${node.host}:${file}`;
  };
};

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
    },
  ];
}

const FIXED_ITEMS: ParityItem[] = [
  {
    id: 'litellm-key',
    label: 'LITELLM_API_KEY',
    value: (facts) => facts.litellmKey,
    fix: copyFile('.config/litellm/api-key', true),
  },
  {
    id: 'models-json',
    label: 'Pi models.json',
    value: (facts) => facts.modelsJson,
    fix: copyFile('.pi/agent/models.json', false),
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
  },
  {
    id: 'capture-helper',
    label: 'capture-helper version',
    value: (facts) => facts.captureHelper,
    fix: (node) => nodeDeployCommand(node.machine),
  },
  {
    id: 'claude-auth',
    label: 'Claude CLI sign-in',
    value: (facts) => (facts.claudeLoggedIn ? 'signed in' : null),
    fix: (node) => ssh(node, 'claude auth login', '-t '),
  },
];

/** The value most nodes have; the first node in machine order wins a tie. */
function baselineValue(values: (string | null)[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((left, right) => right[1] - left[1])[0]?.[0];
}

function parityCheck(item: ParityItem, nodes: NodeParityReport[]): GatewayDoctorCheck {
  const { id, label } = item;
  const values = nodes.map((node) => item.value(node.facts!));
  const expected = baselineValue(values);
  if (!expected)
    return {
      id,
      label,
      ok: true,
      warn: true,
      detail: 'not set up on any connected node',
      hint: item.fix(nodes[0]!),
    };
  const baseline = nodes[values.indexOf(expected)];
  const off = nodes.flatMap((node, index) =>
    values[index] === expected ? [] : [{ node, value: values[index] }],
  );
  if (!off.length) return { id, label, ok: true, detail: `${expected} on ${nodes.length} node(s)` };
  return {
    id,
    label,
    ok: false,
    detail: `expected ${expected}; ${off.map(({ node, value }) => `${node.machine}: ${value ?? 'missing'}`).join(', ')}`,
    hint: off.map(({ node }) => item.fix(node, baseline)).join('\n'),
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
          fix: copyFile(`.config/key-rotation/${name}`, true),
        }),
      ),
    ...FIXED_ITEMS,
  ];
  return [
    ...reports.flatMap(({ machine, error }) =>
      error === undefined
        ? []
        : [
            {
              id: `probe:${machine}`,
              label: `${machine} probe`,
              ok: false,
              detail: error,
              hint: `check the node log, then run: ${nodeDeployCommand(machine)}`,
            },
          ],
    ),
    ...(nodes.length ? items.map((item) => parityCheck(item, nodes)) : []),
  ];
}

async function probeConnectedNodes(): Promise<NodeParityReport[]> {
  const pools = await loadPoolConfigs();
  const nodes = getAllNodes().sort((left, right) => left.machine.localeCompare(right.machine));
  return Promise.all(
    nodes.map(async ({ machine, farmPaths }): Promise<NodeParityReport> => {
      const slots = pools.filter((pool) => pool.machine === machine).flatMap((pool) => pool.slots);
      if (!slots[0]) return { machine, host: machine, error: 'no pool slot names this machine' };
      let report: NodeParityReport = { machine, host: machine };
      try {
        const vars = await loadSlotVars(slots[0].id);
        const env = vars.machineEnv ?? {};
        const skillsDir = env.METAMASK_SKILLS_DIR;
        report = { machine, host: vars.sshTarget || vars.host, skillsDir };
        const request: NodeParityRequest = {
          nodeBins: Object.fromEntries(
            Object.entries(env).filter(([name]) => /(^|_)NODE\d*_BIN$/.test(name)),
          ),
          skillsDir,
          nodeRoot: farmPaths?.code.node,
        };
        const facts = await runNodeProgram<NodeParityFacts>(vars, probeProgram, request, {
          timeout: PROBE_TIMEOUT_MS,
        });
        return { ...report, facts };
      } catch (error) {
        // One unreachable or misconfigured node must not hide the others; its failure is reported as a check.
        return { ...report, error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
}

export async function nodeParitySection(
  probe: () => Promise<NodeParityReport[]> = probeConnectedNodes,
): Promise<GatewayDoctorSection> {
  const reports = await probe();
  return {
    id: 'node-parity',
    label: 'Node parity',
    checks: reports.length
      ? nodeParityChecks(reports)
      : [{ id: 'node-parity', label: 'Nodes', ok: true, warn: true, detail: 'no node connected' }],
  };
}
