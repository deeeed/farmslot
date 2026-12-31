// rpc.ts: gateway → node computer-use requests (NODE_COMPUTER_USE_METHODS).
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { expandTilde } from '@farmslot/capabilities/fs-watch';
import {
  COMPUTER_USE_POLICIES,
  type ComputerUsePolicy,
  NODE_COMPUTER_USE_METHODS,
  type NodeComputerUseHealth,
  type NodeComputerUseStartParams,
  parseComputerUseDriverPin,
} from '@farmslot/protocol';
import type { NodeFarmPaths } from '@farmslot/protocol/node/farm-paths';

import type { ComputerUseHome } from './readiness.js';
import { ComputerUseRuntime } from './runtime.js';

const execFileAsync = promisify(execFile);
const INSTALL_TIMEOUT_MS = 10 * 60_000;

type Params = Record<string, unknown>;

export function computerUseHome(farmPaths: NodeFarmPaths): ComputerUseHome {
  const receiptPath = path.join(
    path.dirname(farmPaths.state.nodeLink),
    'computer-use/locked-screen.json',
  );
  const toolsDir = path.join(path.dirname(farmPaths.code.support), 'tools/cua-driver');
  const running = fileURLToPath(import.meta.url);
  const script = path.join(path.dirname(running), `locked-screen-test${path.extname(running)}`);
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  return {
    toolsDir,
    receiptPath,
    lockedScreenCommand: (app, pin) =>
      [
        quote(process.execPath),
        ...(script.endsWith('.ts') ? ['--import tsx'] : []),
        ...[script, app, receiptPath, pin.executableSha256, pin.teamId].map(quote),
      ].join(' '),
  };
}

function text(params: Params, key: string): string {
  const value = params[key];
  if (typeof value === 'string' && value) return value;
  throw new Error(`Missing required string param: ${key}`);
}

function probeParams(params: Params): Pick<NodeComputerUseStartParams, 'pin' | 'policy'> {
  const policy = COMPUTER_USE_POLICIES.find((entry) => entry === params.policy);
  if (!policy) throw new Error('Unknown computer-use policy');
  return { pin: parseComputerUseDriverPin(params.pin), policy: policy satisfies ComputerUsePolicy };
}

export class ComputerUseRpc {
  private readonly runtime: ComputerUseRuntime;

  constructor(
    private readonly home: ComputerUseHome,
    changed: (health: NodeComputerUseHealth) => void,
  ) {
    this.runtime = new ComputerUseRuntime(home, changed);
  }

  async sweep(): Promise<void> {
    if (process.platform === 'darwin') await this.runtime.sweep();
  }

  /** The gateway link or this service is going away: nobody is left to release the lease. */
  async abandon(reason: 'link-lost' | 'node-stopped'): Promise<void> {
    if (process.platform === 'darwin') await this.runtime.stop(reason);
  }

  async handle(method: string, params: Params): Promise<unknown> {
    if (process.platform !== 'darwin') throw new Error('Computer use needs a Mac.');
    switch (method) {
      case NODE_COMPUTER_USE_METHODS.probe:
        return this.runtime.probe(probeParams(params));
      case NODE_COMPUTER_USE_METHODS.install: {
        const probe = probeParams(params);
        const scripts = path.join(expandTilde(text(params, 'supportDir')), 'scripts/computer-use');
        await execFileAsync(
          process.execPath,
          [path.join(scripts, 'install-cua-driver.mjs'), '--dest', this.home.toolsDir],
          { timeout: INSTALL_TIMEOUT_MS },
        );
        return this.runtime.probe(probe);
      }
      case NODE_COMPUTER_USE_METHODS.start:
        return this.runtime.start({
          ...probeParams(params),
          runId: text(params, 'runId'),
          slotId: text(params, 'slotId'),
          slotRepo: expandTilde(text(params, 'slotRepo')),
          // Validated and normalized by the gateway from the project file.
          profile: params.profile as NodeComputerUseStartParams['profile'],
        });
      case NODE_COMPUTER_USE_METHODS.status:
        return this.runtime.health();
      case NODE_COMPUTER_USE_METHODS.stop: {
        const slotId = typeof params.slotId === 'string' ? params.slotId : undefined;
        const { stopped } = await this.runtime.stop(slotId ? 'released' : 'revoked', slotId);
        return { stopped, health: this.runtime.health() };
      }
      default:
        throw new Error(`Unknown computer-use method: ${method}`);
    }
  }
}
