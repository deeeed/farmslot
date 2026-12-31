import type { SubStepRecord } from './step-io.js';

export interface DispatchStepInput {
  slotId: string;
  runner?: string;
  model?: string;
  taskFile: string;
}

/** Consecutive parts of one native dispatch, in milliseconds. */
export interface NativeDispatchTimings {
  /** Slot, reservation, account and launch configuration checks. */
  admissionMs?: number;
  authCheckMs?: number;
  /** Launch preflight and the runner's own start. */
  launchMs?: number;
  /** From the first prompt's send to the runner accepting it. */
  firstPromptMs?: number;
}

export interface DispatchStepOutput {
  success: boolean;
  subSteps: SubStepRecord[];
  launchCommand?: string;
  readinessWaitMs?: number;
  timings?: NativeDispatchTimings;
  promptSent?: boolean;
  cliCommand?: string;
}
