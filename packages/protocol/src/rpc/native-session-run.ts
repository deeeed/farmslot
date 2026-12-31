import type {
  NativeSessionReadParams,
  NativeSessionSendParams,
  NativeSessionTargetParams,
} from './native-session.js';

/** Address the worker of a lead-driven run by run; the gateway resolves its current pin. */
export interface NativeSessionRunTarget {
  runId: string;
}
export type NativeSessionRunSendParams = NativeSessionRunTarget &
  Omit<NativeSessionSendParams, keyof NativeSessionTargetParams>;
export type NativeSessionRunReadParams = NativeSessionRunTarget &
  Omit<NativeSessionReadParams, keyof NativeSessionTargetParams>;
