// onboarding/project-operation-child.ts: one import, update, check or export for the gateway, which
// starts it detached and reads the events file. Nobody is there to answer a prompt.
import { appendFileSync, readFileSync } from 'node:fs';

import type { ProjectChildEvent, ProjectChildRequest } from '@farmslot/protocol';

import type { AddProgress } from './add.js';
import { PackOperationError } from './pack-error.js';
import { exportProjectPack } from './pack-export.js';
import { unattendedGitEnv } from './pack-git.js';
import { applyPackOperation, planPackOperation, savePackPreferences } from './pack-operation.js';
import { withoutCredentialsIn } from './pack-source.js';
import { checkPackUpdates } from './pack-status.js';
import { onboardingWorkspace, type Workspace, WorkspaceLockedError } from './workspace.js';

async function runRequest(
  request: ProjectChildRequest,
  ws: Workspace,
  progress: AddProgress,
): Promise<ProjectChildEvent> {
  switch (request.kind) {
    case 'plan': {
      const plan = await planPackOperation(request.request, ws, progress, request.operationId);
      return { type: 'planned', plan };
    }
    case 'apply': {
      const { pack, projects, slots, failures } = await applyPackOperation(request, ws, progress);
      return {
        type: 'applied',
        result: { pack, projects, slots, failures: failures.map(withoutCredentialsIn) },
      };
    }
    case 'check':
      await checkPackUpdates(ws, request.projects);
      return { type: 'done' };
    case 'preferences':
      await savePackPreferences(request.project, request.preferences, ws);
      return { type: 'done' };
    case 'export': {
      const { sha256, projects, files, notes } = await exportProjectPack(
        request.project,
        ws,
        request,
      );
      return { type: 'exported', result: { sha256, projects, files, notes } };
    }
  }
}

function toError(error: unknown): ProjectChildEvent {
  const message = withoutCredentialsIn(error instanceof Error ? error.message : String(error));
  if (error instanceof PackOperationError)
    return {
      type: 'error',
      error: { code: error.code, message, ...(error.runs ? { runs: error.runs } : {}) },
    };
  const code = error instanceof WorkspaceLockedError ? 'PROJECT_BUSY' : 'OPERATION_FAILED';
  return { type: 'error', error: { code, message } };
}

/** Returns whether the operation succeeded; the events file says why it did not. */
export async function runProjectOperation(requestFile: string): Promise<boolean> {
  const request = JSON.parse(readFileSync(requestFile, 'utf-8')) as ProjectChildRequest;
  const emit = (event: ProjectChildEvent) =>
    appendFileSync(request.eventsFile, JSON.stringify(event) + '\n', { mode: 0o600 });
  const { GIT_TERMINAL_PROMPT, GIT_SSH_COMMAND } = unattendedGitEnv();
  Object.assign(process.env, { GIT_TERMINAL_PROMPT, GIT_SSH_COMMAND });
  const progress: AddProgress = {
    step: ({ label, detail }) =>
      emit({
        type: 'step',
        label: withoutCredentialsIn(label),
        ...(detail ? { detail: withoutCredentialsIn(detail) } : {}),
      }),
    info: (message) => emit({ type: 'info', message: withoutCredentialsIn(message) }),
    childOutputToStderr: true,
  };
  try {
    const ws = onboardingWorkspace();
    if (!ws) throw new Error('FARMSLOT_HOME is not initialized; run farmslot init on this machine');
    emit(await runRequest(request, ws, progress));
    return true;
  } catch (error) {
    // The stack belongs in the child's log; the operator gets the message.
    console.error(
      withoutCredentialsIn(error instanceof Error ? (error.stack ?? error.message) : String(error)),
    );
    emit(toError(error));
    return false;
  }
}
