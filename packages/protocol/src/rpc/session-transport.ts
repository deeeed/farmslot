/** How an interactive session runs: Farmslot Chat (native) or the runner CLI in tmux. */
export const SESSION_TRANSPORTS = ['native', 'tmux'] as const;
export type SessionTransport = (typeof SESSION_TRANSPORTS)[number];

/** Farmslot Chat everywhere until an operator saves another default. */
export const DEFAULT_SESSION_TRANSPORT: SessionTransport = 'native';

export function isSessionTransport(value: unknown): value is SessionTransport {
  return value === 'native' || value === 'tmux';
}

/** The gateway's operator default for new interactive sessions, shared by every client. */
export interface SessionTransportSettings {
  defaultTransport: SessionTransport;
  /** False until an operator saves a choice; `defaultTransport` is then the built-in default. */
  configured: boolean;
}

export interface ConfigSessionTransportSetParams {
  defaultTransport: SessionTransport;
}

/** The Farmslot Chat session a roadmap or backlog refinement runs in. */
export interface RefinementNativeSession {
  sessionId: string;
  executionNodeId: string;
}

export interface RefinementTransportParams {
  /** Per-launch override. Omitted uses the operator default; a live tmux refinement is kept. */
  transport?: SessionTransport;
}

export interface RefinementTransportResult {
  /** Where the refinement runs, or would run when only the prompt was prepared. */
  transport: SessionTransport;
  nativeSession?: RefinementNativeSession;
}

export interface RefinementSessionTransportStatus {
  /** Set when a refinement session is live: tmux when its terminal exists, else native. */
  transport?: SessionTransport;
  nativeSession?: RefinementNativeSession;
}
