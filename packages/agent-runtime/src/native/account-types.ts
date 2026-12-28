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
  /** With `quota`: also look up each banked reset. Slower, so only when an operator asks. */
  resetDetails?: boolean;
}

export interface NativeAccountResetOptions extends NativeAccountProbeOptions {
  /** Canonical identity the operator confirmed; any other login is refused before anything is sent. */
  expectedIdentity: string;
  /** Names one attempt at the provider. A retry must repeat it. */
  idempotencyKey: string;
  /** Omitted: the provider picks its next available credit. */
  creditId?: string;
  /** How long the provider may take to answer. */
  timeoutMs?: number;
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
