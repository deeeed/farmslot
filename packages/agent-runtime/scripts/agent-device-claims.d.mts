export interface DeviceClaim {
  deviceKey: string;
  deviceId: string;
  classification: string;
  stateDir: string;
  pid: number;
  startTime: string | null;
}

/** Run `agent-device device <args>` with the CLI at `cliPath` and return its output. */
export function runDeviceCli(cliPath: string, args: string[], timeout?: number): Promise<string>;
/** Undefined when the claims changed while they were read; an undefined entry is unreadable. */
export function readDeviceClaims(
  cliPath: string,
  timeout?: number,
): Promise<(DeviceClaim | undefined)[] | undefined>;
/** Why the claim's owner must be left running; undefined when stopping it ends only its device. */
export function daemonStopRefusal(
  claims: readonly (DeviceClaim | undefined)[],
  claim: DeviceClaim,
): Promise<string | undefined>;
/** SIGTERM and a bounded wait. False when the process is still running after it. */
export function stopDaemon(pid: number, waitMs?: number): Promise<boolean>;

export interface SimulatorClaimRequest {
  /** Name or UDID. */
  simulator: string;
  /** Package root whose agent-device is tried first; `providerRootEnv` names it on the node. */
  providerRoot?: string;
  providerRootEnv?: string;
}

export interface SimulatorClaimResult {
  outcome: 'free' | 'held' | 'skipped';
  /** Daemons this call stopped. */
  stopped: number[];
  /** Why it is held or skipped; for a free simulator, the detached XCTest runner that was stopped. */
  detail?: string;
  /** Skipped because the installed agent-device could not list its claims: one may be left. */
  uninspected?: true;
}

export function main(request: SimulatorClaimRequest): Promise<SimulatorClaimResult>;
