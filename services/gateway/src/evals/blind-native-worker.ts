import path from 'node:path';

import type { NativeWorkerLaunch } from '@farmslot/agent-runtime/native';

import type { SlotVars } from '../core/config.js';
import { blindLaunchEnvironment } from '../runners/launch-command.js';

import {
  blindBoundEnvironment,
  blindStaticEnvironment,
  type BlindTrialWorkerBoundary,
  withoutRecipeNames,
} from './blind-git.js';

/**
 * Names the native host's own process may carry for someone else: the operator's Pi home, and
 * the task or pane the host was started from. A terminal worker's fresh pane has none.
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
/**
 * A blind trial's native launch: the same exact-name allowlist and boundary values as a terminal
 * worker's `withBlindTrialBoundary`. The native host adds what only the node knows (private temp,
 * Pi home) and filters its own environment. The runner never starts under macOS Seatbelt.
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
  const names = withoutRecipeNames(
    [
      ...new Set([
        ...blindLaunchEnvironment(vars, runner, model),
        ...Object.keys(blindBoundEnvironment(boundary)),
      ]),
    ],
    boundary,
  );
  const set = Object.fromEntries(
    Object.entries(input.environment.set).filter(([name]) => names.includes(name)),
  );
  const unset = [...new Set([...input.environment.unset, ...AMBIENT_IDENTITY])].filter(
    (name) => !Object.hasOwn(set, name),
  );
  return {
    environment: { set, unset },
    blind: {
      capsule: boundary.capsule,
      // A native host from before Amendment 11 requires the field and refuses its absence.
      seatbelt: false,
      environmentNames: names,
      environment: blindStaticEnvironment(boundary),
    },
  };
}

/**
 * Where a native Codex worker's home is built. A blind worker's goes in its slot runtime, apart
 * from the native host's state directory, which holds every other session.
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
