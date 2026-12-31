// A real gateway on a spare port and a temporary home, with one person, one service and one node
// credential, and the raw HTTP and WebSocket calls of key-bound sign-in (ADR-087).
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { WebSocket } from 'ws';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';
import type { PersonSessionGrant } from '@farmslot/protocol';
import type { DpopClaims, DpopSigner } from '@farmslot/protocol/dpop';

import { freePort, type Reaper, stopProcess } from './isolated-stack.mjs';

const baseEnv: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(FARMSLOT_|GATEWAY_|GW_URL|TMUX|LITELLM_|NODE_OPTIONS|TSX_)/.test(key),
  ),
);

/** Where the proof runs, and what it must clean up. */
export interface TicketFarmHost {
  root: string;
  evidence: string;
  fixture: string;
  reaper: Reaper;
  children: ChildProcess[];
  sockets: WebSocket[];
  /** Every credential, proof and nonce this proof made or saw; none may reach a log. */
  secrets: Set<string>;
}

const DEVICE = { deviceName: 'Ticket proof', deviceKind: 'command-center' };

interface Refusal {
  code: string;
  message: string;
  details?: unknown;
}

interface Issued {
  person: string;
  service: string;
  node: string;
}

/** One gateway home. `start` runs a gateway on it, on the same port every time. */
export class TicketFarm {
  child: ChildProcess | undefined;
  /** Which of the gateway's listeners the next calls use. */
  address = '127.0.0.1';
  private starts = 0;

  private constructor(
    private readonly host: TicketFarmHost,
    readonly name: string,
    readonly dir: string,
    readonly port: number,
    readonly issued: Issued,
  ) {}

  static async create(host: TicketFarmHost, name: string): Promise<TicketFarm> {
    const dir = path.join(host.fixture, name);
    for (const entry of ['home', 'pool', 'projects', 'runs', 'services/gateway'])
      await mkdir(path.join(dir, entry), { recursive: true });
    // What marks a directory as a Farmslot checkout.
    await writeFile(path.join(dir, 'package.json'), '{"name":"farmslot","private":true}');
    await writeFile(path.join(dir, 'services/gateway/package.json'), '{}');
    await writeFile(path.join(dir, 'CLAUDE.md'), '# Ticket proof\n');
    for (const entry of ['scripts', 'packages'])
      await symlink(path.join(host.root, entry), path.join(dir, entry));
    const writer = new CredentialStoreWriter(
      new CredentialStoreRuntime({ FARMSLOT_HOME: path.join(dir, 'home') }),
      true,
    );
    const admin = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
    const issue = (principal: { id: string }) =>
      writer.issueCredential(principal.id, 'ticket-proof').secret;
    const issued = {
      person: issue(writer.createPrincipal({ type: 'person', displayName: 'Owner' }, admin)),
      service: issue(writer.createPrincipal({ type: 'service', displayName: 'Bot' }, admin)),
      node: issue(
        writer.createPrincipal({ type: 'node', machine: 'proof', displayName: 'Node' }, []),
      ),
    };
    for (const secret of Object.values(issued)) host.secrets.add(secret);
    return new TicketFarm(host, name, dir, await freePort(), issued);
  }

  get http(): string {
    return `http://${this.address}:${this.port}`;
  }

  get ws(): string {
    return `ws://${this.address}:${this.port}/ws`;
  }

  /** `listen` names one remote interface; the gateway then also listens on 127.0.0.1. */
  async start(mode?: 'off' | 'optional' | 'required', listen = '127.0.0.1'): Promise<void> {
    const log = openSync(
      path.join(this.host.evidence, `${this.name}-${++this.starts}.log`),
      'w',
      0o600,
    );
    const { dir } = this;
    const child = spawn(
      process.execPath,
      [path.join(this.host.root, 'services/gateway/dist/index.js')],
      {
        cwd: dir,
        detached: true,
        stdio: ['ignore', log, log],
        env: {
          ...baseEnv,
          FARMSLOT_ROOT: dir,
          FARMSLOT_HOME: path.join(dir, 'home'),
          FARMSLOT_PROJECTS_DIR: path.join(dir, 'projects'),
          FARMSLOT_POOL_DIR: path.join(dir, 'pool'),
          FARMSLOT_RUNS_DIR: path.join(dir, 'runs'),
          FARMSLOT_DISPATCH_QUEUE_FILE: path.join(dir, 'queue.json'),
          FARMSLOT_DISABLE_ORCHESTRATION: '1',
          FARMSLOT_DISPATCH_PRESSURE_ADMISSION: 'off',
          GATEWAY_HOST: listen,
          GATEWAY_PORT: String(this.port),
          ...(mode ? { FARMSLOT_GATEWAY_DPOP: mode } : {}),
        },
      },
    );
    closeSync(log);
    this.host.children.push(child);
    this.host.reaper.group(child.pid);
    this.child = child;
    for (const deadline = Date.now() + 60_000; ; ) {
      assert.equal(child.exitCode, null, `gateway ${this.name} exited; see its log`);
      try {
        if ((await fetch(`${this.http}/health`)).ok) return;
      } catch (error) {
        // Refused until the gateway listens.
        if (!(error instanceof TypeError)) throw error;
      }
      assert(Date.now() < deadline, `gateway ${this.name} did not start`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async restart(mode?: 'off' | 'optional' | 'required'): Promise<void> {
    await stopProcess(this.child);
    await this.start(mode);
  }

  /** `farmslot login` in a process of its own; its exit code. */
  async login(home: string, profile: string): Promise<number | null> {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/entry.ts', 'login', profile, '--token', this.issued.person],
      {
        cwd: path.join(this.host.root, 'packages/cli'),
        detached: true,
        stdio: 'ignore',
        env: { ...baseEnv, FARMSLOT_HOME: home, TSX_TSCONFIG_PATH: 'tsconfig.json' },
      },
    );
    this.host.children.push(child);
    this.host.reaper.group(child.pid);
    const [code] = (await once(child, 'exit')) as [number | null];
    return code;
  }

  /** How many tickets the running gateway has accepted. */
  tickets(): number {
    const log = path.join(this.host.evidence, `${this.name}-${this.starts}.log`);
    return readFileSync(log, 'utf8').split('authenticated using ticket').length - 1;
  }

  /** One frame on a socket of its own, or on `socket`. */
  async rpc<T = unknown>(method: string, params: unknown, socket?: WebSocket): Promise<T> {
    const ws = socket ?? (await this.open());
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} was not answered`)), 10_000);
      ws.on('message', (data) => {
        const frame: { id?: string; ok?: boolean; payload: T; error: Refusal } = JSON.parse(
          String(data),
        );
        if (frame.id !== id) return;
        clearTimeout(timer);
        if (frame.ok) resolve(frame.payload);
        else reject(Object.assign(new Error(frame.error.message), frame.error));
      });
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  }

  async open(): Promise<WebSocket> {
    const ws = new WebSocket(this.ws);
    this.host.sockets.push(ws);
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
    return ws;
  }

  connect(params: object, socket?: WebSocket) {
    return this.rpc<{ principal?: { subjectKind: string }; capabilities: { wsTickets?: 1 } }>(
      'auth.connect',
      { clientKind: 'ui', ...params },
      socket,
    );
  }

  async nonce(): Promise<string> {
    const { nonce } = (await (await fetch(`${this.http}/api/auth/dpop`)).json()) as {
      nonce: string;
    };
    this.host.secrets.add(nonce);
    return nonce;
  }

  async proof(signer: DpopSigner, claims: Partial<DpopClaims>): Promise<string> {
    const compact = await signer.sign({
      htm: 'GET',
      htu: `${this.http}/ws`,
      nonce: claims.nonce ?? (await this.nonce()),
      ...claims,
    });
    this.host.secrets.add(compact);
    return compact;
  }

  socketProof(signer: DpopSigner, ticket: string, claims: Partial<DpopClaims> = {}) {
    return this.proof(signer, { rpc: 'auth.connect', credential: ticket, ...claims });
  }

  async post(route: string, body: unknown, headers: Record<string, string>) {
    const response = await fetch(`${this.http}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    assert.equal(response.headers.get('cache-control'), 'no-store', route);
    const answer = (await response.json()) as {
      code?: string;
      ticket: string;
      nonce: string;
      grant: PersonSessionGrant;
    };
    for (const secret of [answer.ticket, answer.nonce]) if (secret) this.host.secrets.add(secret);
    return { status: response.status, ...answer };
  }

  async refresh(signer: DpopSigner, refreshToken: string) {
    const htu = `${this.http}/api/auth/session/refresh`;
    const reply = await this.post(
      '/api/auth/session/refresh',
      { version: 1, clientKind: 'ui', refreshToken },
      { DPoP: await this.proof(signer, { htm: 'POST', htu, credential: refreshToken }) },
    );
    if (reply.grant) this.host.secrets.add(reply.grant.accessToken);
    return reply;
  }

  async ticket(signer: DpopSigner, accessToken: string, compact?: string) {
    const htu = `${this.http}/api/auth/ws-ticket`;
    return this.post(
      '/api/auth/ws-ticket',
      { version: 1, clientKind: 'ui' },
      {
        Authorization: `DPoP ${accessToken}`,
        DPoP: compact ?? (await this.proof(signer, { htm: 'POST', htu, credential: accessToken })),
      },
    );
  }

  async exchange(extra: object = {}): Promise<PersonSessionGrant> {
    const grant = await this.rpc<PersonSessionGrant>('auth.session.exchange', {
      ...DEVICE,
      credential: this.issued.person,
      ...extra,
    });
    this.host.secrets.add(grant.accessToken).add(grant.refreshToken);
    return grant;
  }
}
