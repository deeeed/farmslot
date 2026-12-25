import type { NativeAccountObservation } from '@farmslot/protocol';

export type { NativeAccountObservation } from '@farmslot/protocol';

export interface NativeAccountProbeOptions {
  /** Probe the actual runner execution context, including its native profile variables. */
  cwd: string;
  executable?: string;
  /** Complete effective profile environment. Defaults to the current process environment. */
  env?: NodeJS.ProcessEnv;
  /** Also read the account's quota windows. Login-only checks leave it off to stay fast. */
  quota?: boolean;
}

export type NativeAccountState = Pick<
  NativeAccountObservation,
  | 'login'
  | 'loginExpiresAt'
  | 'authHealth'
  | 'mode'
  | 'identity'
  | 'identityQuality'
  | 'reason'
  | 'quota'
  | 'quotaError'
>;
