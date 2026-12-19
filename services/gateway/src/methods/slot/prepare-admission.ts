import { DEFAULT_BRANCH, type SlotPrepareParams } from '@farmslot/protocol';
import { resolveEffectiveDomain } from '@farmslot/slot-config';

import { getProjectField, type ProjectVars, type SlotVars } from '../../core/index.js';
import {
  assertExecutionReadiness,
  needsExecutionReadiness,
  type ReadinessTarget,
} from '../../run-engine/execution-readiness.js';
import { getRun } from '../../runs/store.js';

import { assertPrerequisitesPassed, checkProjectPrerequisites } from './prerequisites.js';
import type { SlotPrepareInternalOptions } from './shared.js';

/** The commit prepare will put the checkout on; undefined when that is the default branch. */
export function readinessTarget(
  params: Pick<SlotPrepareParams, 'branch' | 'forceNewBranch'>,
  opts: SlotPrepareInternalOptions | undefined,
): ReadinessTarget | undefined {
  // A proof trial's blind base is built during isolation; its files are the pinned real commit's.
  const blindCommit = opts?.pinnedPrepareBaseSha ?? opts?.blindBaseSha;
  if (blindCommit) return { remoteRef: blindCommit, required: true };
  const requested = opts?.startRef?.requestedRef ?? opts?.stackBase?.requestedRef;
  if (requested)
    return {
      remoteRef: requested.replace(/^(?:refs\/remotes\/)?origin\//, 'refs/heads/'),
      required: true,
    };
  if (!params.branch || params.forceNewBranch) return undefined;
  const localRef = `refs/heads/${params.branch}`;
  // A preserved branch is used as the slot holds it; any other is reset to origin's copy.
  return opts?.preserveBranch ? { localRef } : { remoteRef: localRef, localRef };
}

/**
 * Everything that can refuse a prepare from the slot's own state, before prepare changes it. The
 * readiness gate goes first: a project's prerequisites hook may itself install a toolchain. Only
 * the engine's own prepare is gated: binding a run to a slot, or preparing by hand, starts no worker.
 */
export async function admitSlotPrepare(input: {
  params: SlotPrepareParams;
  opts?: SlotPrepareInternalOptions;
  vars: SlotVars;
  projectVars?: ProjectVars;
  signal: AbortSignal;
  stream: { step(name: string, detail: string): void };
}): Promise<void> {
  const { params, opts, vars, projectVars, signal, stream } = input;
  const projectJson = projectVars?.projectJson ?? {};
  const run = params.runId && opts?.requireRunOwnership ? getRun(params.runId) : undefined;
  if (run && needsExecutionReadiness(run))
    await assertExecutionReadiness({
      run,
      vars,
      projectVars,
      defaultBranch: getProjectField(projectJson, 'default_branch') || DEFAULT_BRANCH,
      target: readinessTarget(params, opts),
      signal,
      onStep: (detail) => stream.step('readiness', detail),
    });
  const prerequisites = await checkProjectPrerequisites(
    vars,
    projectJson,
    projectVars,
    resolveEffectiveDomain(params.domain, vars.domain),
  );
  if (prerequisites) {
    stream.step('prerequisites', prerequisites.detail);
    assertPrerequisitesPassed(prerequisites);
  }
}
