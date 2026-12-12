import type { NativeApprovalMode, NativeSessionInfo } from './native-session.js';

/** Approval mode for a new standalone session that names none. Workers keep their launch policy. */
export const DEFAULT_STANDALONE_APPROVAL_MODE: NativeApprovalMode = 'bypass';

/** Policy a saved standalone session holds. Older journals omit it and mean ask. */
export function recordedApprovalMode(
  info: Pick<NativeSessionInfo, 'approvalMode'>,
): NativeApprovalMode {
  return info.approvalMode ?? 'ask';
}
