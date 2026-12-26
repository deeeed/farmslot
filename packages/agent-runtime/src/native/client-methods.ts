import {
  NATIVE_WORKER_COMPACT,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_SEND,
  NATIVE_WORKER_STEER,
  NATIVE_WORKER_TRANSFER,
} from './worker-launch.js';

/** How long a busy census answers launches before the host is asked again. */
export const NATIVE_REFRESH_BUSY_REUSE_MS = 5_000;

export const NATIVE_ADMISSION_METHODS: readonly string[] = [
  'continueWorker',
  'create',
  'ensure',
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_TRANSFER,
];

/** Requests that start or change runner work; a refresh never stops a host under one. */
export const NATIVE_WORK_METHODS: readonly string[] = [
  ...NATIVE_ADMISSION_METHODS,
  'send',
  'steer',
  'steerAllQueued',
  'setApprovalMode',
  'switchProfile',
  'setModel',
  'restoreFiles',
  NATIVE_WORKER_SEND,
  NATIVE_WORKER_STEER,
  NATIVE_WORKER_COMPACT,
];
