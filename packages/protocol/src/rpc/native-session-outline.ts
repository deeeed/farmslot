// Model-written chapter titles for one native session: opt-in, kept by the gateway beside its own
// state and never in the session's journal.

export interface NativeSessionOutlineChapter {
  startSequence: number;
  endSequence: number;
  title: string;
  turns: number;
}

export interface NativeSessionOutline {
  /** A session restarted under a new generation starts a new outline. */
  generation: string;
  /** Last journal sequence the chapters cover. */
  coveredThrough: number;
  /** `provider/model` that wrote the newest chapters. */
  model: string;
  updatedAt: string;
  chapters: NativeSessionOutlineChapter[];
}

export interface NativeSessionOutlineParams {
  sessionId: string;
  executionNodeId?: string;
}

export interface NativeSessionOutlineUpdateParams extends NativeSessionOutlineParams {
  /** Model for this session only, as `provider/model`; null returns to the operator's default. */
  model?: string | null;
  /** Write titles for the turns settled since the last outline. */
  refresh?: true;
}

export interface NativeSessionOutlineResult {
  /** The caller turned chapters on in their settings. Nothing calls a model while it is off. */
  enabled: boolean;
  /** `provider/model` the next refresh uses. */
  model: string;
  modelSource: 'session' | 'preference' | 'gateway';
  outline?: NativeSessionOutline;
  /** A refresh is running, started here or by another client. */
  running: boolean;
  /** Why the last refresh wrote nothing. The rule-made chapters stay. */
  error?: string;
  /** Earliest time another refresh is accepted after a failure. */
  retryAt?: string;
}

/** Push event payload; clients re-read with `native.session.outline.get`. */
export interface NativeSessionOutlineChangedPayload {
  sessionId: string;
  executionNodeId: string;
}
export const NATIVE_SESSION_OUTLINE_CHANGED = 'native.session.outline.changed';
