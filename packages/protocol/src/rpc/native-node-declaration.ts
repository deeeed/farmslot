/** Opt-in declaration made by an authenticated node, not a client-supplied account claim. */
export interface NativeExecutionNodeDeclaration {
  conversationStreaming?: 1;
  /** The node forwards standalone approval settings without dropping them. */
  supportsApprovalMode?: boolean;
  /** The runtime persists server-derived standalone requester attribution. */
  supportsStandaloneDelegation?: boolean;
  /** Source-backed journal/account receipts on the authenticated node connection. */
  supportsObservations?: boolean;
  /** Node accepts explicit trusted executable configuration before admitting profile reads. */
  supportsObservationConfiguration?: boolean;
  /** Node applies the executable map in the node.connect response before starting observations. */
  supportsInitialObservationConfiguration?: boolean;
  ownerPrincipalId: string;
  /** The node routes reserved creation; its retained host is checked separately at invocation. */
  supportsEnsure?: boolean;
  /** Private worker launch contract, separate from ordinary session creation. */
  supportsWorkers?: boolean;
  supportsWorkerStopAttestation?: boolean;
  supportsStructuredResults?: boolean;
  supportsProfiles?: boolean;
  /** A launch carrying the gateway's release list may refresh a host on another runtime. */
  supportsHostRefresh?: boolean;
  /** Run retention may move settled sessions' journals out of host startup replay. */
  supportsSessionArchive?: boolean;
  /** Node supports chunked native chat attachment staging and turn delivery. */
  supportsAttachments?: boolean;
  /** Node supports `native.session.rename` and optional `name` on standalone creation. */
  supportsRename?: boolean;
  /** Node supports optional `env` process environment overrides on standalone creation. */
  supportsSessionEnv?: boolean;
  /** Node supports `native.session.setModel`. */
  supportsSetModel?: boolean;
  /** Node starts chats in new worktrees (`workspace` on `native.session.create`). */
  supportsWorktrees?: boolean;
  /** Node supports `native.session.restoreFiles`. */
  supportsFileRestore?: boolean;
  /** Node materializes and reads a chat's attached task (`native.session.task.attach`). */
  supportsSessionTask?: boolean;
  /** Node `exec` writes the optional `stdin` field to the command, keeping payloads off argv. */
  supportsExecStdin?: boolean;
  /** Node forwards `expectedLastCommandId` on `native.session.send` and reads a chat's quota. */
  supportsSendGuard?: boolean;
}
