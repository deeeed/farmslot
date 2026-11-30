import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { TestContext } from 'node:test';

import { type Listener, parseGatewayPlist, type ServiceHost } from './gateway-service.js';

/** One launchd job as the fake sees it: what bootstrap read from its plist, and its process. */
export interface FakeJob {
  loaded: boolean;
  pid: number | null;
  port: number;
  /** The address its process listens on: the plist's GATEWAY_HOST unless `effectiveBind` says otherwise. */
  bind: string;
}

/**
 * launchd and the process table as the service sees them: labelled jobs bootstrapped from their
 * plists, each with its own process, port and bind, plus processes launchd does not run.
 */
export interface FakeLaunchd {
  host: ServiceHost;
  calls: string[][];
  jobs: Map<string, FakeJob>;
  /** Sockets of processes launchd does not run, by port. They answer /health on their address. */
  foreign: Map<number, Listener>;
  /** Pids whose sockets accept connections but do not answer /health. */
  silent: Set<number>;
  /** What a label's process really binds (its checkout .env overriding GATEWAY_HOST). */
  effectiveBind: Map<string, string>;
  /** Pids that outlived their job's bootout. */
  lingering: Set<number>;
  /** The next bootout leaves the job's process running. */
  lingerOnBootout: boolean;
  bootstrapFailures: number;
  /** Bootouts launchctl refuses, leaving the job loaded. */
  bootoutRefusals: number;
  /** Labels whose process exits as soon as it starts. */
  crashing: Set<string>;
  /** Loaded com.farmslot.node[.dev] labels. */
  nodeServices: string[];
}

const wildcard = (bind: string) => bind === '' || bind === '0.0.0.0' || bind === '::';

export function fakeLaunchd(t: TestContext, platform: NodeJS.Platform = 'darwin'): FakeLaunchd {
  const agents = mkdtempSync(join(tmpdir(), 'launch-agents-'));
  t.after(() => rmSync(agents, { recursive: true, force: true }));
  let nextPid = 4242;
  let clock = 0;
  const state: Omit<FakeLaunchd, 'host'> = {
    calls: [],
    jobs: new Map(),
    foreign: new Map(),
    effectiveBind: new Map(),
    silent: new Set(),
    lingering: new Set(),
    lingerOnBootout: false,
    bootstrapFailures: 0,
    bootoutRefusals: 0,
    crashing: new Set(),
    nodeServices: [],
  };
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const missing = { status: 113, stdout: '', stderr: 'Could not find service' };
  const spawnFor = (label: string) => (state.crashing.has(label) ? null : nextPid++);
  const running = () => [...state.jobs.values()].filter((job) => job.loaded && job.pid !== null);
  const host: ServiceHost = {
    platform,
    uid: 501,
    launchAgentsDir: agents,
    launchctl: (args) => {
      state.calls.push(args);
      const label = args[0] === 'bootstrap' ? basename(args[2], '.plist') : basename(args[1] ?? '');
      const job = state.jobs.get(label);
      switch (args[0]) {
        case 'print':
          if (label.startsWith('com.farmslot.node'))
            return state.nodeServices.includes(label) ? ok('state = running\n') : missing;
          return job?.loaded
            ? ok(`${args[1]} = {\n\tstate = running\n${job.pid ? `\tpid = ${job.pid}\n` : ''}}`)
            : missing;
        case 'bootstrap': {
          if (state.bootstrapFailures > 0) {
            state.bootstrapFailures -= 1;
            return { status: 5, stdout: '', stderr: 'Input/output error' };
          }
          const installed = parseGatewayPlist(readFileSync(args[2], 'utf8'));
          if (!installed) return { status: 5, stdout: '', stderr: 'invalid plist' };
          state.jobs.set(label, {
            loaded: true,
            pid: spawnFor(label),
            port: installed.port,
            bind: state.effectiveBind.get(label) ?? installed.host,
          });
          return ok();
        }
        case 'bootout':
          if (!job?.loaded) return missing;
          if (state.bootoutRefusals > 0) {
            state.bootoutRefusals -= 1;
            return { status: 5, stdout: '', stderr: 'Boot-out failed: 5: Input/output error' };
          }
          if (state.lingerOnBootout && job.pid !== null) state.lingering.add(job.pid);
          job.loaded = false;
          job.pid = null;
          return ok();
        case 'kickstart':
          if (!job?.loaded) return missing;
          job.pid ??= spawnFor(label);
          return ok();
        default:
          return ok();
      }
    },
    healthy: async (address, port) =>
      host
        .listeners(port)
        .some(
          (socket) =>
            !state.silent.has(socket.pid) && (socket.address === '*' || socket.address === address),
        ),
    listeners: (port) => [
      ...running()
        .filter((job) => job.port === port)
        .map((job) => ({ pid: job.pid ?? 0, address: wildcard(job.bind) ? '*' : job.bind })),
      ...[state.foreign.get(port)].filter((socket): socket is Listener => socket !== undefined),
    ],
    alive: (pid) =>
      state.lingering.has(pid) ||
      running().some((job) => job.pid === pid) ||
      [...state.foreign.values()].some((socket) => socket.pid === pid),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };
  return Object.assign(state, { host });
}
