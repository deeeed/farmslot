// ADR-079 parent link of a session, and the send that lets the gateway resolve that parent.

/** A process's advisory claim of the session it runs in, read from its server-injected env. */
export interface NativeSessionAttributionClaim {
  sessionId: string;
  executionNodeId: string;
}

export interface NativeSessionHierarchy {
  parentSessionId: string;
  /** Omitted means the gateway host (`local`). */
  parentExecutionNodeId?: string;
  /** Short identifier of the spawning surface, such as `copilot` or `lane`. */
  spawnedBy?: string;
  laneLabel?: string;
  /** `false` keeps the gateway from telling the parent when this session's turn ends. */
  parentNotify?: false;
}

/**
 * `native.session.send` to the parent the gateway recorded for the claimed session. It takes no
 * target of its own, and always queues behind the parent's running turn.
 */
export interface NativeSessionSendToParentParams {
  toParent: true;
  commandId: string;
  text: string;
  /** The sending session. The gateway verifies it before it reads its parent. */
  nativeSession: NativeSessionAttributionClaim;
}

/** Added to the send receipt, so the sender can name the session that took the message. */
export interface NativeSessionParentTarget {
  target: { sessionId: string; executionNodeId: string; title?: string };
}
