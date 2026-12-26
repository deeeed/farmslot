import {
  Events,
  type GatewayWorkspaceAccess as WorkspaceAccess,
  Methods,
} from '@farmslot/protocol';

export {
  type GatewayWorkspaceAccess as WorkspaceAccess,
  workspaceAccessFromAuth,
} from '@farmslot/protocol';

const nativeMethods = new Set<string>([
  Methods.GATEWAY_PING,
  Methods.NATIVE_PROFILE_LIST,
  Methods.NATIVE_PROFILE_ADD,
  Methods.NATIVE_PROFILE_STATUS,
  Methods.NATIVE_PROFILE_REMOVE,
  Methods.NATIVE_SESSION_CATALOG,
  Methods.NATIVE_SESSION_LIST,
  Methods.NATIVE_SESSION_CREATE,
  Methods.NATIVE_SESSION_ENSURE,
  Methods.NATIVE_SESSION_READ,
  Methods.NATIVE_SESSION_RENAME,
  Methods.NATIVE_SESSION_SET_MODEL,
  Methods.NATIVE_SESSION_RESTORE_FILES,
  Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD,
  Methods.NATIVE_SESSION_SEND,
  Methods.NATIVE_SESSION_RESPOND,
  Methods.NATIVE_SESSION_INTERRUPT,
  Methods.NATIVE_SESSION_CANCEL,
  Methods.NATIVE_SESSION_EDIT_QUEUED,
  Methods.NATIVE_SESSION_STEER_ALL_QUEUED,
  Methods.NATIVE_SESSION_CLOSE,
  Methods.NATIVE_SESSION_CARD_RECEIPTS_GET,
  Methods.NATIVE_SESSION_CARD_RECEIPTS_UPDATE,
  Methods.NATIVE_SESSION_OUTLINE_GET,
  Methods.NATIVE_SESSION_OUTLINE_UPDATE,
  Methods.NATIVE_SESSION_WORKSPACE_LIST,
  Methods.NATIVE_SESSION_WORKSPACE_INDEX,
  Methods.NATIVE_SESSION_WORKSPACE_READ,
  Methods.NATIVE_SESSION_WORKSPACE_CHANGES,
  Methods.NATIVE_SESSION_WORKSPACE_DIFF,
]);

const personalEvents = new Set<string>([
  Events.RESOURCE_CHANGED,
  Events.OPERATOR_PREFS_UPDATED,
  Events.OPERATOR_PINS_UPDATED,
  Events.OPERATOR_QUICK_ASKS_UPDATED,
]);

/** Farm events need farm access; the gateway sends the others only to the identity they concern. */
export function workspaceAllowsEvent(access: WorkspaceAccess, event: string): boolean {
  return access === 'farm' || personalEvents.has(event);
}

/** Chat with the person's own machines is all Companion shows without farm access, members included. */
export function opensOnlyOwnChat(access: WorkspaceAccess): boolean {
  return access === 'native' || access === 'member';
}

/** A client guard prevents accidental bootstrap; the gateway remains the authority. */
export function workspaceAllowsMethod(
  access: WorkspaceAccess,
  method: string,
  params?: unknown,
): boolean {
  if (
    access === 'farm' ||
    method === Methods.AUTH_CONNECT ||
    method === Methods.GATEWAY_PING ||
    method === Methods.GATEWAY_PERFORMANCE_REPORT ||
    method === Methods.OPERATOR_PREFS_GET ||
    method === Methods.OPERATOR_PREFS_SET ||
    method === Methods.OPERATOR_PINS_GET ||
    method === Methods.OPERATOR_PINS_SET ||
    method === Methods.OPERATOR_QUICK_ASKS_GET ||
    method === Methods.OPERATOR_QUICK_ASKS_SET ||
    method === Methods.AUTH_SESSION_EXCHANGE ||
    method === Methods.AUTH_SESSION_REFRESH ||
    method === Methods.AUTH_SESSION_LIST ||
    method === Methods.AUTH_SESSION_REVOKE
  )
    return true;
  return (
    opensOnlyOwnChat(access) &&
    nativeMethods.has(method) &&
    !(params && typeof params === 'object' && 'worker' in params)
  );
}

export function workspaceHome(access: WorkspaceAccess) {
  return access === 'farm'
    ? '/(tabs)/home'
    : opensOnlyOwnChat(access)
      ? '/native'
      : '/(tabs)/settings';
}

export function canOpenNativeConversation(access: WorkspaceAccess, runId?: string) {
  return access === 'farm' || (opensOnlyOwnChat(access) && !runId);
}
