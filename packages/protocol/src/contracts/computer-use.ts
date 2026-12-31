// ADR-090: bounded computer use. One Mac, one lease, named apps only.

export const COMPUTER_USE_POLICIES = ['dedicated', 'attended', 'off'] as const;
/** What `pool/<machine>.json` lets runs do with a Mac's screen. Absent means `off`. */
export type ComputerUsePolicy = (typeof COMPUTER_USE_POLICIES)[number];

/** Longest one lease may hold the machine, whatever the project asks for. */
export const COMPUTER_USE_LEASE_LIMIT_MS: Readonly<
  Record<Exclude<ComputerUsePolicy, 'off'>, number>
> = { dedicated: 15 * 60_000, attended: 5 * 60_000 };

/** The machine-scoped claim every computer-use provider must declare. */
export const COMPUTER_USE_CLAIM_ID = 'computer-use';

/**
 * Every driver tool a project may list. An allowlist: a tool a newer driver adds
 * (scripts, clipboard, browser, whole-desktop capture) stays refused until it is
 * added here on purpose.
 */
export const COMPUTER_USE_TOOLS = [
  'launch_app',
  'list_windows',
  'get_window_state',
  'click',
  'type_text',
  'press_key',
  'set_value',
  'scroll',
  'kill_app',
] as const;
export type ComputerUseTool = (typeof COMPUTER_USE_TOOLS)[number];

export type ComputerUseApp =
  | { bundleId: string; executable?: never }
  | { executable: string; bundleId?: never };

/** One named profile of a project's `computer_use` block, normalized. */
export interface ComputerUseProfile {
  allowedApps: ComputerUseApp[];
  allowedTools: ComputerUseTool[];
  expiresAfterMs: number;
  idleTimeoutMs: number;
  preconditions: { audioInput: boolean; microphone: boolean };
}

export type ProjectComputerUseConfig = Record<string, ComputerUseProfile>;

/** `scripts/computer-use/cua-driver.pin.json`: the one driver build a node may run. */
export interface ComputerUseDriverPin {
  version: string;
  url: string;
  archiveSha256: string;
  /** SHA-256 of `CuaDriver.app/Contents/MacOS/cua-driver`, not of the standalone CLI. */
  executableSha256: string;
  teamId: string;
}

/** Written by the manual locked-screen test; valid for one driver hash and macOS build. */
export interface ComputerUseLockedScreenReceipt {
  sha256: string;
  osBuild: string;
  at: string;
}

export const COMPUTER_USE_STOP_REASONS = [
  'released',
  'revoked',
  'expired',
  'idle',
  'focus-moved',
  'screen-locked',
  'driver-exited',
  'link-lost',
  'node-stopped',
  'node-crashed',
] as const;
export type ComputerUseStopReason = (typeof COMPUTER_USE_STOP_REASONS)[number];

export interface NodeComputerUseLease {
  leaseId: string;
  runId: string;
  slotId: string;
  expiresAt: string;
}

export interface NodeComputerUseHealth {
  status: 'ready' | 'blocked' | 'absent';
  policy: ComputerUsePolicy;
  version?: string;
  /** Measured on the node, not copied from the pin. */
  sha256?: string;
  accessibility?: boolean;
  screenRecording?: boolean;
  /** Audio input device names, for example "BlackHole 2ch". */
  audioInputs?: string[];
  lockedScreenRefusalVerified: boolean;
  lockedScreenReceipt?: ComputerUseLockedScreenReceipt;
  lease?: NodeComputerUseLease;
  /** How the last lease on this node ended. `clean` is false when something survived teardown. */
  lastStop?: { leaseId: string; reason: ComputerUseStopReason; clean: boolean; at: string };
  blockers: string[];
  checkedAt: string;
}

/** What one lease did, for the `computer-use.json` proof. Identifiers only, never labels or text. */
export interface ComputerUseEvidenceAction {
  at: string;
  tool: ComputerUseTool;
  automationId?: string;
  role?: string;
  deliveryMode?: 'background';
  ok: boolean;
  code?: string;
}

export interface ComputerUseEvidence {
  version: 1;
  leaseId: string;
  driver: { version: string; sha256: string };
  manifestSha256: string;
  actions: ComputerUseEvidenceAction[];
  /** Times the frontmost app differed from the one in front when the lease began. */
  focusViolations: number;
  /**
   * `active` while the lease holds the driver, which is the normal state of a finished recipe:
   * the driver stops when the lease ends, and the node reports that as `lastStop`.
   */
  teardown: 'active' | { reason: ComputerUseStopReason; clean: boolean };
}

export const COMPUTER_USE_REFUSAL_CODES = [
  'TOOL_NOT_ALLOWED',
  'LOCKED_INPUT_FORBIDDEN',
  'FOREGROUND_FORBIDDEN',
  'WINDOW_TARGET_REQUIRED',
  'ARGUMENT_NOT_ALLOWED',
] as const;
export type ComputerUseRefusalCode = (typeof COMPUTER_USE_REFUSAL_CODES)[number];

export interface ComputerUseRefusal {
  code: ComputerUseRefusalCode;
  message: string;
}

/** A lifecycle command the node service runs itself (ADR-090), never a shell command. */
export interface RuntimeCapabilityNodeToolRef {
  kind: 'node-tool';
  tool: 'computer-use';
  /** Profile id in the project's `computer_use` block. */
  profile: string;
  action: 'start' | 'status' | 'stop';
}
