import {
  type PoolRegistration,
  type PoolSlotMode,
  type SlotFixtureOverrides,
  type SlotSharedDevice,
  type SlotTemplateVars,
} from '@farmslot/protocol';
import { type PoolFileEntry } from '@farmslot/protocol/node/slot-by-repo';

// ─── Raw pool JSON shape ───

export interface RawPoolJson {
  machine: string;
  project: string;
  platform: string;
  os: string;
  host: string;
  ssh_user: string;
  android_home?: string;
  claude_path?: string;
  codex_path?: string;
  opencode_path?: string;
  cursor_path?: string;
  grok_path?: string;
  pi_path?: string;
  antigravity_path?: string;
  dispatch_cmd?: string;
  recycle_cmd?: string;
  /** Default domain overlay for dispatches from this machine; slot- and task-level domain override it. */
  domain?: string;
  /**
   * Environment the gateway exports into every shell it runs on this machine:
   * runner launches and reloads, prepare hooks, recipe runs. Wins over the
   * project's command_env. Machine-specific tool locations live here (for
   * example a project harness binary), never in project.json.
   */
  env?: Record<string, string>;
  /** Static review capacity without slots; omitted uses a host-memory default, 0 disables. */
  review_workspaces?: { max_concurrent: number };
  /** Optional explicit directory roots authorized for native folder browsing on this machine. */
  allowed_roots?: string[];
  allowedRoots?: string[];
  /** Automatic slot selection fills machines with a lower value first; omitted is 0. */
  dispatch_priority?: number;
  /** ADR-090; parsed by `parseComputerUsePolicy`. */
  computer_use?: { policy?: string };
  /** Most busy slots automatic slot selection keeps on this machine; omitted is no cap. */
  max_concurrent_runs?: number;
  /** ADR-080 Part B: dedicated devices several slots borrow through `$shared`. */
  shared_resources?: Record<string, unknown>;
  /** A member's own machine (ADR-084). Its presence makes the pool link-only when it is read. */
  registration?: PoolRegistration;
  slots: RawPoolSlot[];
}

export interface RawPoolSlot {
  id: string;
  enabled?: boolean;
  mode?: PoolSlotMode;
  project?: string;
  platform?: string;
  repo: string;
  session: string;
  branch?: string;
  app?: string;
  /** Default domain overlay for this slot; task-level domain overrides it. */
  domain?: string;
  lifecycle?: string;
  agent?: string;
  task?: string | null;
  resources?: Record<string, Record<string, string | number | boolean>>;
  /** Fixture destination to this slot's source file, replacing the pack's default. */
  fixture_overrides?: SlotFixtureOverrides;
  /** Slot-level template vars; they win over project vars. */
  vars?: SlotTemplateVars;
}

// ─── Resolved slot config (mirrors bash load_slot_vars globals) ───

export interface SlotVars {
  slotId: string;
  machine: string;
  platform: string;
  host: string;
  sshUser: string;
  osType: string;
  claudePath: string;
  codexPath: string;
  opencodePath: string;
  cursorPath: string;
  grokPath: string;
  piPath?: string;
  antigravityPath?: string;
  dispatchCmd: string;
  recycleCmd: string;
  repo: string;
  session: string;
  slotMode: PoolSlotMode;
  slotEnabled: boolean;
  sshTarget: string;
  remoteRepo: string;
  projectName: string;
  /** Owned runner hook directory when execution keeps observations outside the checkout. */
  runnerObservabilityDir?: string;
  /** Default task domain: slot.domain ?? pool.domain ?? the pack's default_domain; a task-level domain overrides. */
  domain?: string;
  /** Validated `pool.env`: exported into every shell the gateway runs on this machine. */
  machineEnv?: Record<string, string>;
  // Resource-derived (flattened from slot.resources)
  resourceVars: Record<string, string>;
  /** Validated slot `fixture_overrides`: fixture destination to override source path. */
  fixtureOverrides?: SlotFixtureOverrides;
  /** Validated slot `vars`, rendered as `{{name}}` after the reserved values and before project vars. */
  templateVars?: SlotTemplateVars;
  /** ADR-080 Part B: the shared device this slot borrows, if any (at most one). */
  sharedDevices?: SlotSharedDevice[];
}

export interface ResolvedSlot {
  pool: RawPoolJson;
  /** `$shared` references already normalized to identity fields. */
  slot: RawPoolSlot;
  poolFile: string;
  sharedDevices: SlotSharedDevice[];
}

/** The pool files of the pool directory, as one slot lookup reads them. */
export type SlotPools = readonly PoolFileEntry<RawPoolJson>[];

export interface TaskPaths {
  vars: SlotVars;
  /** Project task dir name the paths were resolved against (e.g. `temp/tasks`). */
  taskDirName: string;
  taskDir: string;
  taskMdPath: string;
  signalPath: string;
}
