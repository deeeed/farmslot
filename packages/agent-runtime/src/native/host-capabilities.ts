import type { HostIdentity, HostRequest } from './ipc.js';
import {
  NATIVE_WORKER_CANCEL,
  NATIVE_WORKER_CONFIRM_STOPPED,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_METHODS,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_UPLOAD_ATTACHMENT,
} from './worker-launch.js';

interface CapabilityRequirement {
  needed: (request: HostRequest) => boolean;
  supported: (host: HostIdentity) => boolean;
  message: string;
}

const STREAMING_LAUNCH_METHODS = new Set<string>([
  'create',
  'ensure',
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
]);

const HOST_CAPABILITY_REQUIREMENTS: readonly CapabilityRequirement[] = [
  {
    needed: (request) =>
      request.method === 'setApprovalMode' ||
      ('params' in request &&
        'approvalMode' in request.params &&
        request.params.approvalMode !== undefined),
    supported: (host) => Boolean(host.supportsApprovalMode),
    message: 'Native host upgrade required for per-session approval modes',
  },
  {
    needed: (request) =>
      request.method === 'switchProfile' ||
      ('params' in request && 'profileId' in request.params && Boolean(request.params.profileId)),
    supported: (host) => Boolean(host.supportsProfiles),
    message:
      'Native host upgrade required for account profiles; existing sessions remain available',
  },
  {
    needed: (request) => request.method === 'setModel',
    supported: (host) => Boolean(host.supportsSetModel),
    message: 'Native host upgrade required to change the model of a chat',
  },
  {
    needed: (request) =>
      request.method === 'quotaStates' ||
      request.method === 'quotaRead' ||
      ('expectedLastCommandId' in request && request.expectedLastCommandId !== undefined),
    supported: (host) => Boolean(host.supportsSendGuard),
    message: 'Native host upgrade required to resume a rate-limited chat',
  },
  {
    needed: (request) => request.method === 'restoreFiles',
    supported: (host) => Boolean(host.supportsFileRestore),
    message: "Native host upgrade required to restore a turn's files",
  },
  {
    needed: (request) =>
      request.method === NATIVE_WORKER_RESUME && Boolean(request.params.relocation),
    supported: (host) => Boolean(host.supportsWorkerRelocation),
    message: 'Native host upgrade required for worker relocation',
  },
  {
    needed: (request) =>
      (request.method === NATIVE_WORKER_RESUME && Boolean(request.params.accountSwitch)) ||
      ('ifFailedCommandId' in request && request.ifFailedCommandId !== undefined),
    supported: (host) => Boolean(host.supportsWorkerAccountSwitch),
    message: 'Native host upgrade required for worker account switches',
  },
  {
    needed: (request) =>
      request.method === NATIVE_WORKER_RESUME ||
      (request.method === NATIVE_WORKER_CANCEL && Boolean(request.resumeCommandId)),
    supported: (host) => Boolean(host.supportsWorkerResumeFence),
    message: 'Native host upgrade required for durable worker resume cancellation',
  },
  {
    needed: (request) => NATIVE_WORKER_METHODS.includes(request.method),
    supported: (host) => Boolean(host.supportsWorkers),
    message:
      'Native host upgrade required for worker launch configuration; existing sessions remain available',
  },
  {
    needed: (request) => request.method === 'ensure',
    supported: (host) => Boolean(host.supportsEnsure),
    message:
      'Native host upgrade required for idempotent creation; existing sessions remain available',
  },
  {
    needed: (request) => request.method === NATIVE_WORKER_CONFIRM_STOPPED,
    supported: (host) => Boolean(host.supportsWorkerStopAttestation),
    message:
      'Native host upgrade required for explicit stopped-process confirmation; existing sessions remain readable',
  },
  {
    needed: (request) =>
      'params' in request &&
      'resultSchema' in request.params &&
      Boolean(request.params.resultSchema),
    supported: (host) => Boolean(host.supportsStructuredResults),
    message: 'Native host upgrade required for schema-bound review results',
  },
  {
    needed: (request) => 'requester' in request && Boolean(request.requester),
    supported: (host) => Boolean(host.supportsStandaloneDelegation),
    message: 'Native host upgrade required for standalone requester attribution',
  },
  {
    needed: (request) =>
      request.method === 'uploadAttachment' ||
      request.method === NATIVE_WORKER_UPLOAD_ATTACHMENT ||
      ('attachments' in request && Boolean(request.attachments?.length)),
    supported: (host) => Boolean(host.supportsAttachments),
    message: 'Native host upgrade required for multimodal chat attachments',
  },
  {
    needed: (request) => request.method === 'close' && Boolean(request.ifIdle),
    supported: (host) => Boolean(host.supportsGuardedClose),
    message: 'Native host upgrade required for idle-guarded session close',
  },
  {
    needed: (request) =>
      'params' in request &&
      'env' in request.params &&
      request.params.env !== undefined &&
      Object.keys(request.params.env).length > 0,
    supported: (host) => Boolean(host.supportsSessionEnv),
    message: 'Native host upgrade required for per-session environment overrides',
  },
  {
    needed: (request) => STREAMING_LAUNCH_METHODS.has(request.method),
    supported: (host) => host.conversationStreaming === 1,
    message: 'Native host upgrade required for conversation streaming before launching new work',
  },
];

/** Return the error message for the first capability `host` lacks for `request`, if any. */
export function missingNativeHostCapability(
  request: HostRequest,
  host: HostIdentity,
): string | undefined {
  for (const requirement of HOST_CAPABILITY_REQUIREMENTS) {
    if (requirement.needed(request) && !requirement.supported(host)) return requirement.message;
  }
  return undefined;
}
