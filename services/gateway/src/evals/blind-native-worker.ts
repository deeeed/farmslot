import path from 'node:path';

import type { NativeWorkerLaunch } from '@farmslot/agent-runtime/native';

import type { SlotVars } from '../core/config.js';
import { blindLaunchEnvironment } from '../runners/launch-command.js';
import { getRunnerDefinition } from '../runners/registry.js';

import { blindStaticEnvironment, type BlindTrialWorkerBoundary } from './blind-git.js';

/**
 * Names the native host's own process may carry for someone else: the operator's runner homes,
 * and the task or pane the host was started from. A terminal worker's fresh pane has none.
 */
const AMBIENT_IDENTITY = [
  'FARMSLOT_TASK_DIR',
  'FARMSLOT_SLOT_ID',
  'FARMSLOT_RUN_ID',
  'FARMSLOT_WORKER_RUN_ID',
  'RECIPE_TASK_DIR',
  'TMUX_PANE',
  // Every capsule prepares its own Pi home (blind-environment.md).
  'PI_CODING_AGENT_DIR',
];
/** Seatbelt denies the operator's stores; an unsandboxed proof worker keeps using them. */
const AMBIENT_RUNNER_HOMES = [
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CURSOR_CONFIG_DIR',
  'CURSOR_DATA_DIR',
  'GROK_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
];

/**
 * A blind trial's native launch: the same exact-name allowlist and boundary values as a terminal
 * worker's `withBlindTrialBoundary`. The native host adds what only the node knows (private temp,
 * runner homes), filters its own environment, and starts the runner under the capsule's profile.
 * Without a boundary the launch is unchanged.
 */
export function blindNativeLaunch(input: {
  boundary: BlindTrialWorkerBoundary | undefined;
  vars: SlotVars;
  runner: string;
  model: string;
  environment: NativeWorkerLaunch['environment'];
}): Pick<NativeWorkerLaunch, 'environment' | 'blind'> {
  const { boundary, vars, runner, model } = input;
  if (!boundary) return { environment: input.environment };
  const seatbelt = boundary.seatbelt !== false;
  const names = [
    ...new Set([
      ...blindLaunchEnvironment(vars, runner, model),
      ...(boundary.providerRoot ? [boundary.providerRoot.name] : []),
    ]),
  ];
  const set = Object.fromEntries(
    Object.entries(input.environment.set).filter(([name]) => names.includes(name)),
  );
  const ambient = [...AMBIENT_IDENTITY, ...(seatbelt ? AMBIENT_RUNNER_HOMES : [])];
  const unset = [...new Set([...input.environment.unset, ...ambient])].filter(
    (name) => !Object.hasOwn(set, name),
  );
  const readiness = seatbelt ? getRunnerDefinition(runner).blindReadiness : undefined;
  const login = readiness?.authEnvironment;
  // claude-ready checks a configured home's prompts; only the host can check its login. Both
  // resolve a relative home as the worker does, from its checkout.
  const storedLoginHome = readiness?.action === 'claude-ready' && set.CLAUDE_CONFIG_DIR;
  return {
    environment: { set, unset },
    blind: {
      capsule: boundary.capsule,
      seatbelt,
      environmentNames: names,
      environment: blindStaticEnvironment(boundary),
      ...(login ? { authEnvironment: [...login] } : {}),
      ...(storedLoginHome
        ? { storedLoginHome: path.posix.resolve(vars.remoteRepo, storedLoginHome) }
        : {}),
    },
  };
}

/**
 * Where a native Codex worker's home is built. A blind worker's goes in its slot runtime: the
 * sandbox denies the native host's state directory, which holds every other session.
 */
export function nativeCodexRuntimeDir(input: {
  stateDirectory?: string;
  runtimeDir: string;
  sessionId: string;
  blind: boolean;
}): string {
  return input.stateDirectory && !input.blind
    ? input.stateDirectory
    : path.posix.join(input.runtimeDir, 'native-workers', input.sessionId);
}
