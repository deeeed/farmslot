import { createRequire } from 'node:module';

import type { SafetyTier } from '@farmslot/protocol';

import type { NativeWorkerFilesystemPolicy } from './worker-launch.js';

/** Inside the runtime roots, what a review may write: whole paths, or only the bytes of files. */
export interface NativeReviewRuntimeAccess {
  writablePaths?: string[];
  dataFiles?: string[];
  /** Files inside writable paths that keep their identity: writable, never removed or replaced. */
  fixedPaths?: string[];
}
export interface NativeProcessSandbox {
  executable: string;
  args: string[];
  /**
   * Set for a blind trial capsule: a private directory for runner state the sandbox denies under
   * HOME. Such a sandbox confines the worker but, unlike a read-only review, grants its tools
   * nothing: the safety tier still decides what runs without asking.
   */
  runnerHome?: string;
}

/** A read-only review sandbox already bounds every tool, so its runner need not ask. */
export function sandboxReplacesApprovals(sandbox: NativeProcessSandbox | undefined): boolean {
  return sandbox !== undefined && sandbox.runnerHome === undefined;
}

/** A runner may run its tools without asking: inside a review sandbox, or above the sandboxed tier. */
export function runsToolsUnasked(options: {
  processSandbox?: NativeProcessSandbox;
  safetyTier?: SafetyTier;
}): boolean {
  return (
    sandboxReplacesApprovals(options.processSandbox) ||
    Boolean(options.safetyTier && options.safetyTier !== 'sandboxed')
  );
}
const implementation = createRequire(import.meta.url)('../../scripts/review-filesystem.cjs') as {
  available(): boolean;
  sandbox(
    policy: NativeWorkerFilesystemPolicy,
    runtimeRoots: string[],
    configurationRoots?: string[],
    runtimeAccess?: NativeReviewRuntimeAccess,
  ): Promise<{ sandbox: NativeProcessSandbox; temporaryDirectory: string }>;
};
export const hostReviewSandboxAvailable = implementation.available;
/** Shared with terminal review launches; trust settings cannot weaken source protection. */
export const reviewProcessSandbox = implementation.sandbox;
