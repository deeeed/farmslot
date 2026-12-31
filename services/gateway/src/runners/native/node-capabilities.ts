import {
  NATIVE_WORKER_CONFIRM_STOPPED,
  NATIVE_WORKER_UPLOAD_ATTACHMENT,
} from '@farmslot/agent-runtime/native';
import {
  Methods,
  NATIVE_SESSION_TASK_STATUS,
  type NativeExecutionNodeDeclaration,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';

interface RemoteNodeCapabilityCheck {
  needed: (
    method: string,
    params: Record<string, unknown>,
    worker: boolean,
    needsProfiles: boolean,
  ) => boolean;
  supported: (capabilities: NativeExecutionNodeDeclaration) => boolean;
  message: string;
}

const REMOTE_NODE_CAPABILITY_CHECKS: readonly RemoteNodeCapabilityCheck[] = [
  {
    needed: (method, params) =>
      params.approvalMode !== undefined || method === Methods.NATIVE_SESSION_SET_APPROVAL_MODE,
    supported: (caps) => Boolean(caps.supportsApprovalMode),
    message: 'Execution node upgrade required for per-session approval modes',
  },
  {
    needed: (method, params) =>
      method === Methods.NATIVE_SESSION_RENAME || params.name !== undefined,
    supported: (caps) => Boolean(caps.supportsRename),
    message: 'Execution node upgrade required for renameable native sessions',
  },
  {
    needed: (_method, params) =>
      params.env !== undefined &&
      typeof params.env === 'object' &&
      params.env !== null &&
      Object.keys(params.env).length > 0,
    supported: (caps) => Boolean(caps.supportsSessionEnv),
    message: 'Execution node upgrade required for per-session environment overrides',
  },
  {
    // An older node drops the guard and would send over a newer message.
    needed: (_method, params) => params.expectedLastCommandId !== undefined,
    supported: (caps) => Boolean(caps.supportsSendGuard),
    message: 'Execution node upgrade required to resume a rate-limited chat',
  },
  {
    needed: (method) => method === Methods.NATIVE_SESSION_SET_MODEL,
    supported: (caps) => Boolean(caps.supportsSetModel),
    message: 'Execution node upgrade required to change the model of a chat',
  },
  {
    // An older node ignores the option and would start the chat in the shared checkout.
    needed: (method, params) =>
      method === Methods.NATIVE_SESSION_CREATE && params.workspace !== undefined,
    supported: (caps) => Boolean(caps.supportsWorktrees),
    message: 'Execution node upgrade required to start a chat in a new worktree',
  },
  {
    needed: (method) => method === Methods.NATIVE_SESSION_RESTORE_FILES,
    supported: (caps) => Boolean(caps.supportsFileRestore),
    message: "Execution node upgrade required to restore a turn's files",
  },
  {
    needed: (method) =>
      method === Methods.NATIVE_SESSION_TASK_ATTACH || method === NATIVE_SESSION_TASK_STATUS,
    supported: (caps) => Boolean(caps.supportsSessionTask),
    message: 'Execution node upgrade required for tasks on native chats',
  },
  {
    needed: (method) => method === NATIVE_WORKER_CONFIRM_STOPPED,
    supported: (caps) => Boolean(caps.supportsWorkerStopAttestation),
    message:
      'Execution node upgrade required for explicit stopped-process confirmation; existing sessions remain readable',
  },
  {
    needed: (_method, _params, _worker, needsProfiles) => needsProfiles,
    supported: (caps) => Boolean(caps.supportsProfiles),
    message: 'Execution node upgrade required for native account profiles',
  },
  {
    needed: (method) => method === Methods.NATIVE_SESSION_ENSURE,
    supported: (caps) => Boolean(caps.supportsEnsure),
    message:
      'Native execution node upgrade required for idempotent creation; existing sessions remain available',
  },
  {
    needed: (method, params) =>
      method === Methods.NATIVE_SESSION_ATTACHMENT_READ ||
      method === Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD ||
      method === NATIVE_WORKER_UPLOAD_ATTACHMENT ||
      (Array.isArray(params.attachments) && params.attachments.length > 0),
    supported: (caps) => Boolean(caps.supportsAttachments),
    message: 'Execution node upgrade required for multimodal chat attachments',
  },
  {
    needed: (_method, _params, worker) => worker,
    supported: (caps) => Boolean(caps.supportsWorkers),
    message: 'Native execution node upgrade required for worker launch configuration',
  },
];

/** Fail closed before forwarding native session RPCs to a node lacking required capabilities. */
export function assertRemoteNodeCapabilities(
  capabilities: NativeExecutionNodeDeclaration,
  method: string,
  params: Record<string, unknown>,
  worker: boolean,
  needsProfiles: boolean,
): void {
  for (const check of REMOTE_NODE_CAPABILITY_CHECKS) {
    if (check.needed(method, params, worker, needsProfiles) && !check.supported(capabilities)) {
      throw new GatewayMethodError('NATIVE_SESSION_ERROR', check.message);
    }
  }
}
