import { AsyncLocalStorage } from 'node:async_hooks';

import type { SlotVars } from './config.js';
import type { ExecOnSlotOptions, ExecResult } from './exec.js';

export type SlotCommandExecutor = (
  vars: SlotVars,
  command: string,
  options: ExecOnSlotOptions,
) => Promise<ExecResult>;

const execution = new AsyncLocalStorage<SlotCommandExecutor>();

/** Owned workspaces keep nested runner reads and input on their authorized transport. */
export function withSlotCommandExecutor<T>(
  executor: SlotCommandExecutor,
  operation: () => Promise<T>,
): Promise<T> {
  return execution.run(executor, operation);
}

const unmounted = new AsyncLocalStorage<true>();

/** Runs a slot's commands from `/`: its checkout is on a volume that is not mounted. */
export function withUnmountedCheckout<T>(operation: () => Promise<T>): Promise<T> {
  return unmounted.run(true, operation);
}

/** Where a slot command runs: its checkout unless the caller named another directory. */
export function slotCommandCwd(vars: SlotVars, cwd = vars.remoteRepo): string {
  return unmounted.getStore() && cwd === vars.remoteRepo ? '/' : cwd;
}

export function currentSlotCommandExecutor(): SlotCommandExecutor | undefined {
  return execution.getStore();
}
