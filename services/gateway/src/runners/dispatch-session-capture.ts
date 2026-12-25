import type { loadSlotVars } from '../core/config.js';

import { runnerNeedsPostLaunchPrompt } from './registry.js';
import {
  captureRunnerSessionMetadata,
  resolvePersistedRunnerSessionBinding,
  type RunnerSessionCaptureOptions,
  type RunnerSessionMetadata,
} from './session-process.js';

type CaptureRunnerSessionMetadata = typeof captureRunnerSessionMetadata;

/**
 * Capture the session of a runner that got its task at launch. A runner that
 * still waits for its prompt has no session file yet, so polling for one only
 * delays that prompt; the capture after delivery binds it.
 */
export async function captureRunnerSessionBeforePrompt(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runner: string,
  beforePaths: string[],
  options: RunnerSessionCaptureOptions = {},
  capture: CaptureRunnerSessionMetadata = captureRunnerSessionMetadata,
): Promise<RunnerSessionMetadata> {
  if (runnerNeedsPostLaunchPrompt(runner))
    return { runnerSessionId: null, runnerSessionPath: null };
  return capture(vars, runner, beforePaths, options);
}

/**
 * A runner may not create its persisted session until its first prompt is
 * accepted. Preserve an exact pre-prompt binding when one exists; otherwise
 * capture again after prompt acceptance using the same dispatch boundary and
 * pane attribution. Each attempt must supply the complete id/path pair by
 * itself — fields are never borrowed across attempts.
 */
export async function recaptureRunnerSessionMetadataIfMissing(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runner: string,
  beforePaths: string[],
  initial: RunnerSessionMetadata,
  options: RunnerSessionCaptureOptions = {},
  capture: CaptureRunnerSessionMetadata = captureRunnerSessionMetadata,
): Promise<RunnerSessionMetadata> {
  const initialBinding = resolvePersistedRunnerSessionBinding([
    {
      label: 'pre-prompt session capture',
      runnerSessionId: initial.runnerSessionId,
      runnerSessionPath: initial.runnerSessionPath,
    },
  ]).binding;
  if (initialBinding) return initialBinding;

  const recaptured = await capture(vars, runner, beforePaths, options);
  const recapturedBinding = resolvePersistedRunnerSessionBinding([
    {
      label: 'post-prompt session capture',
      runnerSessionId: recaptured.runnerSessionId,
      runnerSessionPath: recaptured.runnerSessionPath,
    },
  ]).binding;
  return recapturedBinding ?? { runnerSessionId: null, runnerSessionPath: null };
}
