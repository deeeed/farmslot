/**
 * Where a node's Pi providers really send work. A provider name is only a label: `localsparks`
 * can be pointed at a hosted router, so a self-hosted target also needs a private address.
 */
import { BlockList, isIP } from 'node:net';

import type { WorkerTransport } from '@farmslot/protocol';

import type { ProjectVars, SlotVars } from '../core/config.js';
import { farmNodeCommand } from '../core/farm-node.js';
import { withMachineEnv } from '../core/project-env.js';
import { shellQuote } from '../core/tmux.js';
import { runRunnerSlotCommand } from '../host-services/runner-slot-ops.js';

import { wrapWorkerShellCommand } from './launch-command.js';

const PRIVATE_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const)
  PRIVATE_ADDRESSES.addSubnet(network, prefix, 'ipv4');
PRIVATE_ADDRESSES.addAddress('::1', 'ipv6');
PRIVATE_ADDRESSES.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_ADDRESSES.addSubnet('fe80::', 10, 'ipv6');

/** Other names are not resolved: a name that could be public does not prove a private route. */
export function isPrivateNetworkHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  const family = isIP(host);
  if (family) return PRIVATE_ADDRESSES.check(host, family === 4 ? 'ipv4' : 'ipv6');
  return host === 'localhost' || host.endsWith('.local');
}

/**
 * Runs on the node in the worker's environment. Only provider ids and hostnames leave it.
 * `models.json` is read by Pi's own rule: a byte order mark, line comments and trailing commas are
 * valid. The router mirrors `listPiProviderSources` in scripts/runners/pi-farmslot-providers.mjs.
 */
export const PROVIDER_HOSTS_SCRIPT = String.raw`
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const hosts = {};
const add = (id, url) => {
  if (url === undefined) return;
  let host = '';
  try { host = new URL(/^https?:\/\//i.test(url) ? url : 'http://' + url).hostname; }
  catch (error) { if (error.code !== 'ERR_INVALID_URL') throw error; }
  (hosts[id] = hosts[id] || []).push(host);
};
const directory = (process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'))
  .replace(/^~(?=\/|$)/, os.homedir());
let config = {};
try {
  const source = fs.readFileSync(path.join(directory, 'models.json'), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (token) => token[0] === '"' ? token : '')
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (token, tail) => tail ?? token);
  config = JSON.parse(source);
}
catch (error) { if (error.code !== 'ENOENT') { console.error('Pi models.json is unreadable'); process.exit(1); } }
for (const [id, provider] of Object.entries(config.providers || {})) {
  add(id, provider.baseUrl);
  for (const model of [...(provider.models || []), ...Object.values(provider.modelOverrides || {})]) add(id, model.baseUrl);
}
if (process.env.FARMSLOT_PI_ROUTER_URL) add(process.env.FARMSLOT_PI_ROUTER_ID || 'router', process.env.FARMSLOT_PI_ROUTER_URL);
console.log(JSON.stringify(hosts));
`;

function parseProviderHosts(output: string): Map<string, string[]> | null {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    return null; // Shell noise around the report proves nothing about an address.
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const hosts = new Map<string, string[]>();
  for (const [provider, addresses] of Object.entries(value)) {
    if (!Array.isArray(addresses) || !addresses.every((host) => typeof host === 'string'))
      return null;
    hosts.set(provider, addresses);
  }
  return hosts;
}

/**
 * Pi providers whose every configured address is private. An unread node proves none, and so does
 * a native run: it can launch under a named Pi profile with its own addresses, unseen here.
 */
export async function readPrivatePiProviders(
  vars: SlotVars,
  project: ProjectVars,
  run: { transport?: WorkerTransport; domain?: string | null },
): Promise<ReadonlySet<string>> {
  if (run.transport === 'native') return new Set();
  const command = wrapWorkerShellCommand(
    withMachineEnv(farmNodeCommand(`-e ${shellQuote(PROVIDER_HOSTS_SCRIPT)}`, vars), vars),
    { vars, projectJson: project.projectJson, projectVars: project, runDomain: run.domain },
  );
  const result = await runRunnerSlotCommand(vars, command, { timeout: 10_000 });
  const hosts = result.exitCode === 0 ? parseProviderHosts(result.stdout) : null;
  if (!hosts) {
    console.warn(
      `[provider-fallback] ${vars.machine}: could not read Pi provider addresses (exit ${result.exitCode}); no self-hosted target is offered`,
    );
    return new Set();
  }
  return new Set(
    [...hosts]
      .filter(([, addresses]) => addresses.every(isPrivateNetworkHost))
      .map(([provider]) => provider),
  );
}
