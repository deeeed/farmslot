import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import type { ServiceHost } from './gateway-service.js';

/** launchd as the service sees it: one job that bootstrap loads and runs, bootout removes. */
export interface FakeLaunchd {
  host: ServiceHost;
  calls: string[][];
  loaded: boolean;
  running: boolean;
  /** A process launchd does not manage holds the port. */
  foreignPort: boolean;
  bootstrapFailures: number;
  /** Loaded com.farmslot.node[.dev] labels. */
  nodeServices: string[];
}

export function fakeLaunchd(t: TestContext, platform: NodeJS.Platform = 'darwin'): FakeLaunchd {
  const agents = mkdtempSync(join(tmpdir(), 'launch-agents-'));
  t.after(() => rmSync(agents, { recursive: true, force: true }));
  const state: Omit<FakeLaunchd, 'host'> = {
    calls: [],
    loaded: false,
    running: false,
    foreignPort: false,
    bootstrapFailures: 0,
    nodeServices: [],
  };
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const host: ServiceHost = {
    platform,
    uid: 501,
    launchAgentsDir: agents,
    launchctl: (args) => {
      state.calls.push(args);
      switch (args[0]) {
        case 'print':
          if (args[1]?.includes('com.farmslot.node'))
            return state.nodeServices.some((label) => args[1].endsWith(`/${label}`))
              ? ok('state = running\n')
              : { status: 113, stdout: '', stderr: 'Could not find service' };
          return state.loaded
            ? ok(`gui/501/x = {\n\tstate = running\n${state.running ? '\tpid = 4242\n' : ''}}`)
            : { status: 113, stdout: '', stderr: 'Could not find service' };
        case 'bootstrap':
          if (state.bootstrapFailures > 0) {
            state.bootstrapFailures -= 1;
            return { status: 5, stdout: '', stderr: 'Input/output error' };
          }
          state.loaded = true;
          state.running = true;
          return ok();
        case 'bootout':
          state.loaded = false;
          state.running = false;
          return ok();
        case 'kickstart':
          state.running = true;
          return ok();
        default:
          return ok();
      }
    },
    healthy: async () => state.running,
    portInUse: async () => state.running || state.foreignPort,
    sleep: async () => {},
  };
  return Object.assign(state, { host });
}
