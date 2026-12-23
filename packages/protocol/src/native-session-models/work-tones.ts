import type { NativeSessionObservableWork } from '../rpc/native-session-observable-work.js';

export type WorkTone = 'ok' | 'warn' | 'fail' | 'accent' | 'muted';

export const WORK_STATE_TONES: Readonly<Record<NativeSessionObservableWork['state'], WorkTone>> = {
  queued: 'muted',
  running: 'accent',
  blocked: 'warn',
  done: 'ok',
  failed: 'fail',
  cancelled: 'muted',
};
