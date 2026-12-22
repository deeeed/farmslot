// Reads one worktree's Observable Work units for display (docs/specs/observable-work-v1.md §3.3,
// §6, §7). Strictly read-only: nothing here creates, locks or writes anything under the work root.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import {
  NATIVE_SESSION_OBSERVABLE_WORK_CAPS,
  type NativeSessionObservableWork,
  normalizeNativeSessionObservableWork,
} from '@farmslot/protocol';

import {
  classifyWorkSnapshot,
  COMMAND_CAPTURE_FORMAT,
  commandCaptureResolver,
  findWorkUnit,
  isTerminalWorkState,
  ObservableWorkError,
  type ProofTarget,
  repoNameOfRemote,
  unitEvidenceStore,
  verifyWorkProof,
  WORK_ID,
  type WorkSnapshot,
  worktreeWorkRoot,
  type WorkWatermark,
} from '../observable-work/index.js';

import { limiter } from './cwd-git.js';
import { NativeStderrCapture } from './stderr.js';

const GIT_TIMEOUT_MS = 2_000;
/** Unread units one pass takes, most recently touched first; the caller asks for the next pass. */
const MAX_PASS = 512;
/** Watched per worktree: open units, and directories still waiting for a readable snapshot. */
const MAX_OPEN_WATCHES = 16;
const MAX_AWAITED_WATCHES = 4;
/** Unit files read before other work of this process gets a turn. */
const READ_BATCH = 32;

const limited = limiter(4);
const statsLimited = limiter(32);

/** Raw stdout, or undefined when Git refuses: not a worktree, no commit, no origin, timed out. */
function git(cwd: string, args: string[]): Promise<Buffer | undefined> {
  // An inherited GIT_DIR or GIT_WORK_TREE would name another checkout.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        encoding: 'buffer',
        timeout: GIT_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

export interface WorktreeIdentity {
  /** The worktree's collection root, which may not exist yet. */
  root: string;
  topLevel: string;
  gitDir: string;
  /** Holds the repository's `config`; a linked worktree shares it. */
  commonDir: string;
}

/** Which work root a directory's worktree has, or undefined outside a worktree. */
export async function worktreeIdentity(cwd: string): Promise<WorktreeIdentity | undefined> {
  const [topLevel, gitDir] = await limited(() =>
    Promise.all(
      ['--show-toplevel', '--absolute-git-dir'].map(async (flag) => {
        const output = await git(cwd, ['rev-parse', flag]);
        if (!output) return undefined;
        const end = output.at(-1) === 0x0a ? output.length - 1 : output.length;
        try {
          return await realpath(output.subarray(0, end), { encoding: 'buffer' });
        } catch {
          // The worktree was removed after Git answered; it has no units to show.
          return undefined;
        }
      }),
    ),
  );
  if (!topLevel || !gitDir) return undefined;
  const ownDir = gitDir.toString();
  // Only a linked worktree has this file; the main one's Git directory is the common one.
  const link = path.join(ownDir, 'commondir');
  const commonDir = existsSync(link)
    ? path.resolve(ownDir, (await readFile(link, 'utf8')).trim())
    : ownDir;
  return {
    root: worktreeWorkRoot(topLevel, gitDir, process.env),
    topLevel: topLevel.toString(),
    gitDir: ownDir,
    commonDir,
  };
}

/** Where one capture lives: the blobs it names, and its manifest with the run result. */
function evidenceDirectories(store: string, digest: string): string[] {
  return [
    path.join(store, 'blobs', 'sha256'),
    path.join(store, 'bundles', digest.replace(/^sha256:/, '')),
  ];
}

/** Identity of every evidence file; a write, replacement or removal changes it. */
async function evidenceState(store: string, digest: string): Promise<string[]> {
  const files = await Promise.all(
    evidenceDirectories(store, digest).map(async (directory) => {
      try {
        const names = await readdir(directory);
        return await Promise.all(
          names.sort().map((name) =>
            statsLimited(async () => {
              const { ino, size, mtimeMs, ctimeMs } = await lstat(path.join(directory, name));
              return [name, ino, size, mtimeMs, ctimeMs].join(':');
            }),
          ),
        );
      } catch {
        // Missing or changing evidence: the check itself then says it does not hold.
        return ['unreadable'];
      }
    }),
  );
  return files.flat();
}

/** The checkout's own repository and commit: what a proof has to match. */
async function currentTarget({ topLevel }: WorktreeIdentity): Promise<ProofTarget | undefined> {
  const [head, origin] = await limited(() =>
    Promise.all([
      git(topLevel, ['rev-parse', 'HEAD']),
      git(topLevel, ['config', '--get', 'remote.origin.url']),
    ]),
  );
  const revision = head?.toString().trim();
  if (!revision) return undefined;
  const repo = (origin && repoNameOfRemote(origin.toString())) || path.basename(topLevel);
  return { repo, revision };
}

/** Values too short to be a credential would blank ordinary words. */
const redactor = new NativeStderrCapture(
  Object.fromEntries(Object.entries(process.env).filter(([, value]) => (value?.length ?? 0) >= 8)),
);

/** One display line: no credential, no home path, at most `max` characters. */
export function displayText(value: string, max: number): string {
  const home = homedir();
  const redacted = redactor.redact(value);
  const line = (home.length > 1 ? redacted.replaceAll(home, '~') : redacted)
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  const characters = [...line];
  return characters.length > max ? `${characters.slice(0, max - 1).join('')}…` : line;
}

function summarize(
  { id, title, state, at, plan, steps, ask }: WorkSnapshot,
  verifiedPass: boolean,
): NativeSessionObservableWork | undefined {
  const caps = NATIVE_SESSION_OBSERVABLE_WORK_CAPS;
  const open = ask && ask.reply === undefined ? displayText(ask.text, caps.ask) : '';
  const named = steps?.map((step, index) => ({
    ...step,
    title: displayText(step.title, caps.stepTitle) || `Step ${index + 1}`,
  }));
  const current = named
    ? named.find(({ status }) => status === 'in_progress')?.title
    : plan?.current && displayText(plan.current, caps.currentStep);
  return normalizeNativeSessionObservableWork({
    id,
    title: displayText(title, caps.title) || 'Untitled work',
    state,
    ...(plan ? { done: plan.done, total: plan.total } : {}),
    ...(current ? { currentStep: current } : {}),
    ...(named ? { steps: named } : {}),
    ...(open ? { ask: { text: open } } : {}),
    verifiedPass,
    updatedAt: at,
  });
}

/** One finished check, and what it was made against. */
interface ProofCheck {
  digest: string;
  target?: string;
  evidence: string;
  verifiedPass: boolean;
}

/**
 * The accepted units of one worktree. Only its newest open and its newest finished unit can be a
 * session's current one, so only their proofs are checked.
 */
export class WorktreeUnits {
  /** What was accepted of each unit, kept while its file is away: a rollback stays one (§3.3). */
  private readonly watermarks = new Map<string, WorkWatermark>();
  /** Undefined while a unit has no readable bytes, or bytes that are no valid successor. */
  private readonly known = new Map<string, WorkSnapshot | undefined>();
  private readonly seen = new Set<string>();
  /** Listed but not read yet, oldest first. */
  private unread: string[] = [];
  private readonly proofs = new Map<string, ProofCheck>();
  private target?: ProofTarget;

  constructor(readonly identity: WorktreeIdentity) {}

  /** Units worth a watch: open ones, the shown finished one, and those without a snapshot yet. */
  watchedIds(): string[] {
    const open = this.accepted().filter(({ state }) => !isTerminalWorkState(state));
    const awaited = [...this.known.keys()].filter(
      (id) => !this.known.get(id) && !this.watermarks.get(id)?.terminal,
    );
    const ids = [...open.slice(0, MAX_OPEN_WATCHES), ...this.candidates()].map(({ id }) => id);
    return [...new Set([...ids, ...awaited.reverse().slice(0, MAX_AWAITED_WATCHES)])];
  }

  /** Changes exactly when what a session can show does. */
  signature(): string {
    return JSON.stringify(
      this.candidates().map(({ id, seq, proof }) => [id, seq, this.verified(id, proof)]),
    );
  }

  /** Where the evidence of the shown proofs is, for the caller to watch before `verify`. */
  evidenceDirectories(): string[] {
    return this.proven().flatMap(({ id, proof }) =>
      evidenceDirectories(unitEvidenceStore(this.identity.root, id), proof.digest),
    );
  }

  /**
   * Lists the root, and reads the units followed so far and one pass of those not read before.
   * True when more of them are left.
   */
  async discover(): Promise<boolean> {
    let names: string[];
    try {
      names = await readdir(this.identity.root);
    } catch {
      // No unit was created here yet, or the root is unreadable: there is nothing to show.
      names = [];
    }
    const listed = new Set(names.filter((name) => WORK_ID.test(name)));
    for (const id of this.seen) {
      if (listed.has(id)) continue;
      this.seen.delete(id);
      this.known.delete(id);
    }
    const fresh = [...listed].filter((id) => !this.seen.has(id));
    for (const id of fresh) this.seen.add(id);
    this.unread.push(...(await this.oldestFirst(fresh)));
    const pass = this.unread.splice(-MAX_PASS);
    await this.read([...this.known.keys(), ...pass]);
    const finished = this.accepted().filter(({ state }) => isTerminalWorkState(state));
    for (const { id } of finished.slice(1)) this.known.delete(id);
    return this.unread.length > 0;
  }

  private async oldestFirst(ids: string[]): Promise<string[]> {
    if (ids.length <= MAX_PASS) return ids;
    const dated = await Promise.all(
      ids.map((id) =>
        statsLimited(async () => {
          try {
            return { id, at: (await lstat(path.join(this.identity.root, id))).mtimeMs };
          } catch {
            // Removed since the listing: it is read last, as absent.
            return { id, at: 0 };
          }
        }),
      ),
    );
    return dated.sort((a, b) => a.at - b.at).map(({ id }) => id);
  }

  /** Reads these units again. */
  async read(ids: readonly string[]): Promise<void> {
    for (const [index, id] of ids.entries()) {
      if (index % READ_BATCH === READ_BATCH - 1) await setImmediate();
      if (this.seen.has(id)) this.known.set(id, this.accept(id));
    }
  }

  private accept(id: string): WorkSnapshot | undefined {
    try {
      const unit = findWorkUnit(this.identity.root, id);
      if (!unit) return undefined;
      const observed = classifyWorkSnapshot(this.watermarks.get(id), unit.bytes);
      this.watermarks.set(id, observed.watermark);
      return ['new', 'advanced', 'duplicate'].includes(observed.kind)
        ? observed.snapshot
        : undefined;
    } catch (error) {
      // A corrupt or unreadable unit is not shown. The session and its other units are unaffected.
      if (error instanceof ObservableWorkError) return undefined;
      throw error;
    }
  }

  /** Checks the shown proofs again whose evidence or target may have changed, and new ones. */
  async verify(changed: { target: boolean; evidence: boolean }): Promise<void> {
    const proven = this.proven();
    for (const id of this.proofs.keys())
      if (!proven.some((unit) => unit.id === id)) this.proofs.delete(id);
    if (!proven.length) {
      // Nothing watches the target until the next proof, which has to read it again.
      this.target = undefined;
      return;
    }
    if (changed.target || !this.target) this.target = await currentTarget(this.identity);
    const { target } = this;
    const current = JSON.stringify(target);
    for (const { id, proof } of proven) {
      const last = this.proofs.get(id);
      const same = last?.digest === proof.digest && last.target === current;
      if (same && !changed.evidence) continue;
      const store = unitEvidenceStore(this.identity.root, id);
      const evidence = JSON.stringify(await evidenceState(store, proof.digest));
      if (same && last.evidence === evidence) continue;
      const registry = new Map([[COMMAND_CAPTURE_FORMAT, commandCaptureResolver({ store })]]);
      const verifiedPass =
        target !== undefined && verifyWorkProof(proof, registry, target).verifiedPass;
      this.proofs.set(id, { digest: proof.digest, target: current, evidence, verifiedPass });
    }
  }

  /** Only of the very proof that was checked: a replaced one is unverified until its own check. */
  private verified(id: string, proof: WorkSnapshot['proof']): boolean {
    const check = this.proofs.get(id);
    return (
      check !== undefined &&
      proof?.format === COMMAND_CAPTURE_FORMAT &&
      check.digest === proof.digest &&
      check.verifiedPass
    );
  }

  private accepted(): WorkSnapshot[] {
    return [...this.known.values()]
      .flatMap((snapshot) => (snapshot ? [snapshot] : []))
      .sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
  }

  /** The newest open unit, then the newest finished one. */
  private candidates(): WorkSnapshot[] {
    const units = this.accepted();
    const open = units.find(({ state }) => !isTerminalWorkState(state));
    const finished = units.find(({ state }) => isTerminalWorkState(state));
    return [open, finished].flatMap((unit) => (unit ? [unit] : []));
  }

  private proven() {
    return this.candidates().flatMap(({ id, proof }) =>
      proof?.format === COMMAND_CAPTURE_FORMAT ? [{ id, proof }] : [],
    );
  }

  /**
   * The current unit, unless it was last touched before `since`: an earlier session's leftovers in
   * the same worktree are not this session's work.
   */
  summary(since = 0): NativeSessionObservableWork | undefined {
    const unit = this.candidates().find(({ at }) => at >= since);
    return unit && summarize(unit, this.verified(unit.id, unit.proof));
  }
}
