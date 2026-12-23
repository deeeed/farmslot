import type { NativeSessionTargetParams } from './native-session.js';
import type {
  NativeSessionObservableWork,
  NativeSessionObservableWorkStep,
} from './native-session-observable-work.js';

// `native.session.work.read`: everything the Work Inspector shows about a chat's unit, read on
// demand by the node that owns the worktree. It only reads: `work.json`, the evidence beside it
// and Git. List rows keep the small summary of native-session-observable-work.ts.

/** Longest text preview, and largest image, one artifact read returns. */
export const NATIVE_SESSION_WORK_ARTIFACT_TEXT_BYTES = 64 * 1024;
export const NATIVE_SESSION_WORK_ARTIFACT_IMAGE_BYTES = 1024 * 1024;
/** Most units `history` lists. */
export const NATIVE_SESSION_WORK_HISTORY = 20;
/** Most changed files a read names; `dirtyCount` has them all. */
export const NATIVE_SESSION_WORK_DIRTY_FILES = 50;

export interface NativeSessionWorkReadParams extends NativeSessionTargetParams {
  /**
   * What the caller's row showed. It makes a changed unit another query, so a shared cache reads
   * again exactly when there is something new, and the node looks at Git again for it.
   */
  revision?: string;
  /** Also return this piece of the current proof's evidence, by the digest the detail gave. */
  artifact?: string;
  /** Another unit of the session, by the id `history` gave. Default: its current unit. */
  unitId?: string;
}

export interface NativeSessionWorkStepDetail extends NativeSessionObservableWorkStep {
  note?: string;
  /** ISO 8601 UTC. */
  startedAt?: string;
  finishedAt?: string;
  evidence?: string[];
  files?: string[];
}

export interface NativeSessionWorkAsk {
  id: string;
  status: 'open' | 'resolved';
  prompt: string;
  options: { key: string; label: string }[];
  /** The accepted option. Absent on a resolved question that was rejected or withdrawn. */
  chosen?: string;
  /** A reply its owner has not resolved yet. */
  reply?: string;
  at: string;
}

export interface NativeSessionWorkArtifactRef {
  name: string;
  /** Hex digest; `artifact` in the read parameters. */
  sha256: string;
  bytes: number;
}

/** The captured run behind the proof, from its own evidence. */
export interface NativeSessionWorkRun {
  command: string;
  exitCode: number | null;
  signal?: string;
  /** The commit it ran on, and whether tracked files differed from it. */
  headSha: string;
  dirty: boolean;
  log: NativeSessionWorkArtifactRef;
  attachments: NativeSessionWorkArtifactRef[];
}

export interface NativeSessionWorkProof {
  digest: string;
  headSha?: string;
  /** What this node checked itself. */
  byteIntegrity: 'verified' | 'mismatch' | 'unresolved';
  targetMatch: 'match' | 'mismatch' | 'unknown';
  executionOutcome: 'passed' | 'failed' | 'unverified';
  reasons: string[];
  run?: NativeSessionWorkRun;
  /** What the agent reported. No node checks these. */
  checks?: { name: string; status: 'pass' | 'fail' | 'warn' | 'pending'; detail?: string }[];
  breakPaths?: { caught: number; total: number };
  reviewVerdict?: 'approved' | 'changes_requested' | 'commented';
}

export interface NativeSessionWorkGit {
  /** Absent on a detached HEAD. */
  branch?: string;
  headSha: string;
  /** The branch `ahead` and `diffstat` compare with, like origin/main. Absent when there is none. */
  base?: string;
  ahead?: number;
  /** From the merge base to the working tree, uncommitted changes to tracked files included. */
  diffstat?: { added: number; deleted: number; files: number };
  dirtyFiles: { path: string; status: string }[];
  dirtyCount: number;
  /**
   * HEAD's signature. `valid` only when Git checked an SSH signature against this host's allowed
   * signers; `present` is a signature nobody checked here.
   */
  signature: {
    kind: 'ssh' | 'gpg' | 'x509' | 'none';
    status: 'valid' | 'invalid' | 'present' | 'none';
  };
}

export interface NativeSessionWorkDetail {
  /** The same summary the session's row carries. */
  summary: NativeSessionObservableWork;
  note?: string;
  steps: NativeSessionWorkStepDetail[];
  /** Oldest first; an open question is the last one. */
  asks: NativeSessionWorkAsk[];
  proof?: NativeSessionWorkProof;
  git?: NativeSessionWorkGit;
}

export type NativeSessionWorkArtifact = { sha256: string; name: string } & (
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'image'; mediaType: string; base64: string }
  /** Neither text nor a small image: its name and size are all a preview can say. */
  | { kind: 'binary' }
);

export interface NativeSessionWorkReadResult {
  /** Null when the session has no current unit, or none with the `unitId` asked for. */
  work: NativeSessionWorkDetail | null;
  /**
   * The session's newest units, the current one included, newest first. Only a proof checked just
   * now is judged here; read a unit for its own. Absent from a host that predates it.
   */
  history?: NativeSessionObservableWork[];
  artifact?: NativeSessionWorkArtifact;
}
