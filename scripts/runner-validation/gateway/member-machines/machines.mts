// What the member-machine proof shares: machines that join, connect, record and leave.
import assert from 'node:assert/strict';
import { type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import WebSocket from 'ws';

import {
  isGitHubSignInStartResult,
  isRecord,
  Methods,
  type NodeEnrollmentCreateResult,
  type NodeEnrollmentListResult,
  parseGitHubReturn,
  PROTOCOL_VERSION,
} from '@farmslot/protocol';

import type { GatewayConnection } from '../../../../packages/cli/src/gateway-client.js';

import { type } from '../github-identity/browser.mjs';
import {
  anonymous,
  env,
  farm,
  github,
  http,
  readStore,
  refusal,
  root,
  source,
  start,
  tokenOf,
  ui,
} from '../github-identity/stack.mjs';

export const CAM = 201;
export const DAN = 202;
export const MACHINE = 'cam-gh-mbp';
export const url = http.replace('http', 'ws');
export const laptop = path.join(root, 'laptop');
export const laptopHome = path.join(laptop, 'node-home');
export const sshLog = path.join(root, 'ssh.log');
export const poolFile = (machine: string) => path.join(farm, 'pool', `${machine}.json`);
export const enrollmentFile = path.join(farm, '.node-enrollments.json');

export const enrollments = (): Array<Record<string, unknown>> =>
  JSON.parse(fs.readFileSync(enrollmentFile, 'utf8')).enrollments;
export const lastEnrollment = (machine: string) =>
  enrollments()
    .filter((record) => record.machine === machine)
    .at(-1);

/** Programs the gateway finds before the real ones. They connect to nothing. */
export function replaceRemoteShells(): string {
  const bin = path.join(root, 'gateway-bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(sshLog, '');
  for (const name of ['ssh', 'scp', 'sftp', 'rsync'])
    fs.writeFileSync(
      path.join(bin, name),
      `#!/bin/sh\necho "${name} $*" >> ${sshLog}\nexit 255\n`,
      { mode: 0o755 },
    );
  return bin;
}
export const sshStarts = () => fs.readFileSync(sshLog, 'utf8').split('\n').filter(Boolean);

export async function gitHubToken(userId: number): Promise<string> {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const reply = await anonymous().call(Methods.AUTH_GITHUB_START, { challenge, returnTarget: ui });
  assert.ok(isGitHubSignInStartResult(reply));
  github.signedInAs = userId;
  let next = reply.authorizeUrl;
  for (let hop = 0; hop < 2; hop += 1)
    next = (await fetch(next, { redirect: 'manual' })).headers.get('location') ?? '';
  const back = parseGitHubReturn(new URL(next).hash);
  assert.ok(back && 'code' in back);
  const grant = await tokenOf({ github: { code: back.code, verifier } });
  assert.ok(grant);
  return grant.accessToken;
}

export interface RawNode {
  /** Everything the gateway sent that is not an answer to this node's own requests. */
  commands: unknown[];
  send: (frame: unknown) => void;
  call: (method: string, params: unknown) => Promise<Record<string, unknown>>;
  closed: Promise<number>;
  close: () => void;
}

/** A node that only records: what reaches it is what the gateway sent. */
export async function rawNode(machine: string, token: string): Promise<RawNode> {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  const commands: unknown[] = [];
  const answers = new Map<string, (frame: Record<string, unknown>) => void>();
  ws.on('message', (data) => {
    const frame: unknown = JSON.parse(data.toString());
    const answer = isRecord(frame) ? answers.get(String(frame.id)) : undefined;
    if (isRecord(frame) && frame.type === 'res' && answer) answer(frame);
    else commands.push(frame);
  });
  const node: RawNode = {
    commands,
    send: (frame) => ws.send(JSON.stringify(frame)),
    call: (method, params) =>
      new Promise((resolve) => {
        const id = randomUUID();
        answers.set(id, resolve);
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
      }),
    closed: new Promise((resolve) => ws.once('close', resolve)),
    close: () => ws.close(),
  };
  const auth = await node.call(Methods.AUTH_CONNECT, { clientKind: 'node', token });
  if (!auth.ok) {
    ws.close();
    throw Object.assign(new Error('refused'), auth.error);
  }
  const connected = await node.call('node.connect', {
    machine,
    pid: process.pid,
    protocolVersion: PROTOCOL_VERSION,
    nodeLink: { commands: 1 },
  });
  if (!connected.ok) {
    ws.close();
    throw Object.assign(new Error('refused'), connected.error);
  }
  return node;
}

/** Creates a code and redeems it as a machine would, without the CLI. */
export async function joinRaw(member: GatewayConnection, label: string) {
  const created = await member.call<NodeEnrollmentCreateResult>(Methods.NODE_ENROLLMENT_CREATE, {
    gatewayUrl: url,
    label,
  });
  const grant = await anonymous().call(Methods.NODE_ENROLLMENT_REDEEM, {
    code: created.code,
    os: 'linux',
    homeDir: '/home/x',
  });
  assert.ok(isRecord(grant) && typeof grant.credential === 'string');
  return { machine: created.machine, code: created.code, credential: grant.credential };
}

export function startLaptopNode(ownerPrincipalId: string): ChildProcess {
  const bin = path.join(laptop, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.copyFileSync(
    path.join(source, 'scripts/runner-validation/fixtures/native-stream-latency-claude.cjs'),
    path.join(bin, 'claude'),
  );
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  // A deployed node carries these beside its bundle; from source it looks for them beside the pool.
  const scripts = path.join(laptopHome, 'scripts');
  if (!fs.existsSync(scripts)) fs.symlinkSync(path.join(source, 'scripts'), scripts);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('FARMSLOT_')),
  );
  return start('laptop-node', 'services/node/src/index.ts', {
    ...inherited,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: laptop,
    CLAUDE_CONFIG_DIR: path.join(laptop, 'claude'),
    TMUX_TMPDIR: path.join(root, 'tmux'),
    FARMSLOT_HOME: laptopHome,
    FARMSLOT_POOL_DIR: path.join(laptopHome, 'pool'),
    FARMSLOT_NODE_TOKEN: fs
      .readFileSync(path.join(laptopHome, 'member-node/credential'), 'utf8')
      .trim(),
    FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: ownerPrincipalId,
    GATEWAY_URL: url,
    MACHINE_NAME: MACHINE,
    TSX_TSCONFIG_PATH: path.join(source, 'services/node/tsconfig.json'),
    SCREEN_CONTROL_SOCKET: path.join(root, 's.sock'),
    NATIVE_LATENCY_DELTAS: '3',
  });
}

export const enrolled = async (admin: GatewayConnection, machine: string) =>
  (await admin.call<NodeEnrollmentListResult>(Methods.NODE_ENROLLMENT_LIST, {})).enrollments.find(
    (entry) => entry.machine === machine,
  );

/** Everything a revoked or departed machine may still try. */
export async function assertGone(machine: string, credential: string, code: string) {
  const [, credentialId] = credential.split('_');
  const refused = {
    credential: await refusal(rawNode(machine, credential)),
    code: await refusal(
      anonymous().call(Methods.NODE_ENROLLMENT_REDEEM, { code, os: 'linux', homeDir: '/home/x' }),
    ),
    poolFile: fs.existsSync(poolFile(machine)),
    principal: readStore().principals.some(
      ({ subject }) => subject.type === 'node' && subject.machine === machine,
    ),
  };
  assert.equal(refused.credential, 'AUTH_FAILED');
  assert.equal(refused.code, 'PAIRING_FAILED');
  assert.equal(refused.poolFile, false);
  assert.equal(refused.principal, false);
  assert.ok(!readStore().credentials.some(({ id }) => credentialId && id === credentialId));
  return refused;
}
