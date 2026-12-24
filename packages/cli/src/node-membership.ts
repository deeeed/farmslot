// This machine as a member's own node (ADR-084): what `farmslot node join` stores and `leave` removes.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, platform } from 'node:os';
import path from 'node:path';

import { readPrivateFile, writePrivateFile } from '@farmslot/credential-store';
import {
  isRecord,
  Methods,
  type NodeEnrollmentGrant,
  type NodeEnrollmentOs,
  type NodeEnrollmentRedeemParams,
  parseNodeEnrollmentGrant,
} from '@farmslot/protocol';
import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';
import { linkOnlyTarget, NODE_LINK_FLAG } from '@farmslot/protocol/node/slot-by-repo';

import { GatewayClient, GatewayRpcError } from './gateway-client.js';
import { farmslotRoot } from './slot-context.js';

const TIMEOUT_MS = 15_000;

export interface NodeMembership {
  machine: string;
  gatewayUrl: string;
  ownerPrincipalId: string;
}

/** Its own home, so joining never replaces a node or gateway this person already runs here. */
export function memberNodeHome(selected?: string): string {
  return path.resolve(selected ?? path.join(homedir(), '.farmslot-member'));
}

const membershipFile = (home: string) => path.join(home, 'member-node', 'enrollment.json');
const credentialFile = (home: string) => path.join(home, 'member-node', 'credential');
const poolFile = (home: string, machine: string) =>
  path.join(resolveFarmPaths({ role: 'node', home, env: {} }).pool, `${machine}.json`);

export function readMembership(home: string): NodeMembership | null {
  if (!existsSync(membershipFile(home))) return null;
  const value: unknown = JSON.parse(readFileSync(membershipFile(home), 'utf8'));
  if (
    !isRecord(value) ||
    typeof value.machine !== 'string' ||
    typeof value.gatewayUrl !== 'string' ||
    typeof value.ownerPrincipalId !== 'string'
  )
    throw new Error(`${membershipFile(home)} is not a valid enrollment.`);
  const { machine, gatewayUrl, ownerPrincipalId } = value;
  return { machine, gatewayUrl, ownerPrincipalId };
}

/** The credential travels over this address, so it must be TLS, or not leave this machine. */
export function joinAddress(value: string): string {
  if (!URL.canParse(value)) throw new Error(`${value} is not a gateway address.`);
  const url = new URL(value);
  if (url.protocol === 'wss:' || (url.protocol === 'ws:' && isLoopbackHost(url.hostname)))
    return value;
  throw new Error('Join needs the wss:// address of the gateway.');
}

function thisOs(): NodeEnrollmentOs {
  const os = platform();
  if (os === 'darwin' || os === 'linux') return os;
  throw new Error('A Farmslot node runs on macOS or Linux.');
}

/** Refuses before the code is used up. */
export function assertCanJoin(home: string, installs: boolean): NodeEnrollmentOs {
  const joined = readMembership(home);
  if (joined)
    throw new Error(
      `This machine is already ${joined.machine}. Run farmslot node leave first, or pass another --home.`,
    );
  if (installs && !existsSync(deployScript()))
    throw new Error(
      `The node installs from a Farmslot checkout, and ${deployScript()} is missing.`,
    );
  return thisOs();
}

export async function redeemCode(
  gatewayUrl: string,
  code: string,
  os: NodeEnrollmentOs,
): Promise<NodeEnrollmentGrant> {
  const params: NodeEnrollmentRedeemParams = { code, os, homeDir: homedir() };
  const client = new GatewayClient({ url: gatewayUrl, timeout: TIMEOUT_MS, credential: null });
  const grant = parseNodeEnrollmentGrant(await client.call(Methods.NODE_ENROLLMENT_REDEEM, params));
  if (!grant)
    throw new Error(
      'The gateway left out part of this machine’s configuration, so nothing was installed. Update Farmslot here and create a new code.',
    );
  return grant;
}

/** The credential goes first: the gateway returns it once. */
export function saveMembership(home: string, gatewayUrl: string, grant: NodeEnrollmentGrant): void {
  writePrivateFile(credentialFile(home), grant.credential);
  const marker = path.join(home, 'config', 'instance.json');
  if (!existsSync(marker)) {
    mkdirSync(path.dirname(marker), { recursive: true });
    writeFileSync(marker, `${JSON.stringify({ layout: 2, name: 'member' })}\n`);
  }
  const pool = poolFile(home, grant.machine);
  mkdirSync(path.dirname(pool), { recursive: true });
  writeFileSync(
    pool,
    `${JSON.stringify(
      {
        machine: grant.machine,
        ...linkOnlyTarget(grant.machine),
        env: { [NODE_LINK_FLAG]: '1' },
        slots: [],
      },
      null,
      2,
    )}\n`,
  );
  const membership: NodeMembership = {
    machine: grant.machine,
    gatewayUrl,
    ownerPrincipalId: grant.ownerPrincipalId,
  };
  writePrivateFile(membershipFile(home), JSON.stringify(membership, null, 2));
}

function deployScript(): string {
  return path.join(farmslotRoot(), 'scripts', 'deploy-node.sh');
}

/** The deploy reads the machine's name, owner and credential from the home, never from arguments. */
export function runNodeService(home: string, action: 'install' | 'remove'): void {
  const { FARMSLOT_NODE_TOKEN: _token, ...env } = process.env;
  const result = spawnSync(
    'bash',
    [
      deployScript(),
      hostname().split('.')[0],
      '--home',
      home,
      ...(action === 'remove' ? ['--remove-service'] : []),
    ],
    { stdio: ['ignore', 'inherit', 'inherit'], env },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      action === 'install'
        ? `The node service was not installed. This machine keeps its credential; retry with: bash ${deployScript()} "$(hostname -s)" --home ${home}`
        : 'The node service was not removed.',
    );
}

/** Tells the gateway to forget this machine. True when the gateway had already done so. */
export async function leaveGateway(home: string, membership: NodeMembership): Promise<boolean> {
  const token = readPrivateFile(credentialFile(home), (message) => {
    throw new Error(message);
  });
  const client = new GatewayClient({
    url: membership.gatewayUrl,
    timeout: TIMEOUT_MS,
    credential: { token },
  });
  try {
    await client.call(Methods.NODE_ENROLLMENT_LEAVE);
    return false;
  } catch (error) {
    // An administrator removed this machine first, so only its files are left to clean up.
    if (error instanceof GatewayRpcError && error.code === 'AUTH_FAILED') return true;
    throw error;
  }
}

export function forgetMembership(home: string, membership: NodeMembership): void {
  rmSync(path.join(home, 'member-node'), { recursive: true, force: true });
  rmSync(poolFile(home, membership.machine), { force: true });
}
