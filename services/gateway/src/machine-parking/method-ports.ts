/**
 * Dependency-inverted application ports invoked by `machine-parking/`.
 *
 * `machine-parking` depends only on these interfaces; the upper `methods/`
 * layer registers concrete implementations via `registerMachineParkingMethodPorts`.
 */
import type {
  PRStatusParams,
  PRStatusResult,
  RunPauseParams,
  RunPauseResult,
  RunResumeParams,
} from '@farmslot/protocol';

import type { RunResumeAcknowledgement } from '../run-lifecycle/resume-types.js';

export type MachineParkingEmit = (event: string, payload: unknown) => void;

export interface MachineParkingMethodPorts {
  runPauseTransitionLocked(
    params: RunPauseParams,
    emit: MachineParkingEmit,
    options?: { machineParkingPause?: boolean },
  ): Promise<RunPauseResult>;
  runResumeTransitionLocked(
    params: RunResumeParams,
    emit: MachineParkingEmit,
    options?: { machineParkingRestore?: boolean; suppressMonitorNudge?: boolean },
  ): Promise<RunResumeAcknowledgement>;
  prStatus(params: PRStatusParams): Promise<PRStatusResult>;
}

export const MACHINE_PARKING_METHOD_PORT_KEYS = [
  'runPauseTransitionLocked',
  'runResumeTransitionLocked',
  'prStatus',
] as const;

type _AssertMachineParkingPortKeysComplete = [
  Exclude<keyof MachineParkingMethodPorts, (typeof MACHINE_PARKING_METHOD_PORT_KEYS)[number]>,
  Exclude<(typeof MACHINE_PARKING_METHOD_PORT_KEYS)[number], keyof MachineParkingMethodPorts>,
] extends [never, never]
  ? true
  : never;
const _assertMachineParkingPortKeysComplete: _AssertMachineParkingPortKeysComplete = true;
void _assertMachineParkingPortKeysComplete;

let registeredPorts: Partial<MachineParkingMethodPorts> = {};

export function registerCompleteMachineParkingMethodPorts(
  ports: MachineParkingMethodPorts,
  options?: { onlyIfUnset?: boolean },
): void {
  registerMachineParkingMethodPorts(ports, options);
}

export function registerMachineParkingMethodPorts(
  ports: Partial<MachineParkingMethodPorts>,
  options?: { onlyIfUnset?: boolean },
): void {
  if (!options?.onlyIfUnset) {
    registeredPorts = { ...registeredPorts, ...ports };
    return;
  }
  const next: Partial<MachineParkingMethodPorts> = { ...registeredPorts };
  for (const key of Object.keys(ports) as Array<keyof MachineParkingMethodPorts>) {
    if (!next[key] && ports[key]) {
      Object.assign(next, { [key]: ports[key] });
    }
  }
  registeredPorts = next;
}

export function getMachineParkingMethodPort<K extends keyof MachineParkingMethodPorts>(
  name: K,
): MachineParkingMethodPorts[K] {
  const impl = registeredPorts[name];
  if (!impl) {
    throw new Error(
      `MachineParking method port '${name}' is not registered; ensure gateway domain ports are wired`,
    );
  }
  return impl;
}

export function resetMachineParkingMethodPortsForTest(): void {
  registeredPorts = {};
}
