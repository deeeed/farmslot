// Reads one worktree's Observable Work units for display (docs/specs/observable-work-v1.md §3.3,
// §6, §7). Strictly read-only: nothing here creates, locks or writes anything under the work root.
import { execFile } from 'node:child_process';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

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
  SNAPSHOT_FILE,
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
/** Newest units considered per worktree; older ones are never the current one. */
const MAX_UNITS = 64;
/** Evidence is hashed again this often, so a file changed later stops reading as verified. */
const PROOF_CHECK_MS = 60_000;

const limited = limiter(4);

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
  return {
    root: worktreeWorkRoot(topLevel, gitDir, process.env),
    topLevel: topLevel.toString(),
    gitDir: gitDir.toString(),
  };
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
  { id, title, state, at, plan, ask }: WorkSnapshot,
  verifiedPass: boolean,
): NativeSessionObservableWork | undefined {
  const caps = NATIVE_SESSION_OBSERVABLE_WORK_CAPS;
  const open = ask && ask.reply === undefined ? displayText(ask.text, caps.ask) : '';
  const current = plan?.current ? displayText(plan.current, caps.currentStep) : '';
  return normalizeNativeSessionObservableWork({
    id,
    title: displayText(title, caps.title) || 'Untitled work',
    state,
    ...(plan ? { done: plan.done, total: plan.total } : {}),
    ...(current ? { currentStep: current } : {}),
    ...(open ? { ask: { text: open } } : {}),
    verifiedPass,
    updatedAt: at,
  });
}

interface KnownUnit {
  /** File identity of the snapshot last read: every publication is a new file. */
  file: string;
  watermark?: WorkWatermark;
  /** Absent while the published bytes are unreadable, or no valid successor (§3.3). */
  snapshot?: WorkSnapshot;
}

/** The accepted units of one worktree and the proof results already established for them. */
export class WorktreeUnits {
  private readonly known = new Map<string, KnownUnit>();
  private readonly proofs = new Map<string, { at: number; verifiedPass: boolean }>();
  private target?: ProofTarget;

  constructor(
    readonly identity: WorktreeIdentity,
    private readonly now: () => number = Date.now,
  ) {}

  /** Units that can still change: open ones newest first, then unreadable ones, as repairable. */
  openIds(): string[] {
    const open = this.accepted().filter(({ state }) => !isTerminalWorkState(state));
    const unreadable = [...this.known].filter(
      ([, { snapshot, watermark }]) => !snapshot && !watermark?.terminal,
    );
    return [...open.map(({ id }) => id), ...unreadable.map(([id]) => id)];
  }

  hasProof(): boolean {
    return this.accepted().some(({ proof }) => proof?.format === COMMAND_CAPTURE_FORMAT);
  }

  /** Changes exactly when something a summary is made from does. */
  signature(): string {
    const units = this.accepted().map(({ id, seq }) => `${id}:${seq}`);
    return JSON.stringify([units, this.hasProof() ? this.target : null]);
  }

  private accepted(): WorkSnapshot[] {
    return [...this.known.values()]
      .flatMap(({ snapshot }) => (snapshot ? [snapshot] : []))
      .sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
  }

  /** Reads what changed on disk. `watchUnit` runs before a unit is read, so no write is missed. */
  async refresh(watchUnit: (id: string) => void): Promise<void> {
    const files = await this.newestFiles();
    const current = new Set(files.map(({ id }) => id));
    for (const id of this.known.keys()) if (!current.has(id)) this.known.delete(id);
    for (const { id, file } of files) {
      const known = this.known.get(id);
      if (known?.file === file) continue;
      if (!known?.watermark?.terminal) watchUnit(id);
      this.known.set(id, this.read(id, file, known?.watermark));
    }
    this.target = this.hasProof() ? await currentTarget(this.identity) : undefined;
  }

  private async newestFiles(): Promise<{ id: string; file: string }[]> {
    const { root } = this.identity;
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      // No unit was created here yet, or the root is unreadable: there is nothing to show.
      return [];
    }
    const files = await Promise.all(
      names
        .filter((name) => WORK_ID.test(name))
        .map(async (id) => {
          try {
            const stats = await lstat(path.join(root, id, SNAPSHOT_FILE));
            return [{ id, at: stats.mtimeMs, file: `${stats.ino}:${stats.mtimeMs}:${stats.size}` }];
          } catch {
            // Its creation never finished, or it was removed meanwhile.
            return [];
          }
        }),
    );
    return files
      .flat()
      .sort((a, b) => b.at - a.at)
      .slice(0, MAX_UNITS);
  }

  private read(id: string, file: string, watermark?: WorkWatermark): KnownUnit {
    const kept = { file, ...(watermark ? { watermark } : {}) };
    try {
      const unit = findWorkUnit(this.identity.root, id);
      if (!unit) return kept;
      const seen = classifyWorkSnapshot(watermark, unit.bytes);
      return ['new', 'advanced', 'duplicate'].includes(seen.kind)
        ? { file, watermark: seen.watermark, snapshot: seen.snapshot }
        : kept;
    } catch (error) {
      // A corrupt or unreadable unit is not shown. The session and its other units are unaffected.
      if (error instanceof ObservableWorkError) return kept;
      throw error;
    }
  }

  /**
   * The newest open unit, else the newest finished one, among those touched since `since`: an
   * earlier session's leftovers in the same worktree are not this session's work.
   */
  summary(since = 0): NativeSessionObservableWork | undefined {
    const units = this.accepted().filter(({ at }) => at >= since);
    const unit = units.find(({ state }) => !isTerminalWorkState(state)) ?? units[0];
    return unit && summarize(unit, this.verify(unit));
  }

  private verify({ id, proof }: WorkSnapshot): boolean {
    if (proof?.format !== COMMAND_CAPTURE_FORMAT || !this.target) return false;
    const key = JSON.stringify([id, proof.digest, this.target]);
    const checked = this.proofs.get(key);
    if (checked && this.now() - checked.at < PROOF_CHECK_MS) return checked.verifiedPass;
    const store = unitEvidenceStore(this.identity.root, id);
    const registry = new Map([[COMMAND_CAPTURE_FORMAT, commandCaptureResolver({ store })]]);
    const { verifiedPass } = verifyWorkProof(proof, registry, this.target);
    if (this.proofs.size >= MAX_UNITS) this.proofs.clear();
    this.proofs.set(key, { at: this.now(), verifiedPass });
    return verifiedPass;
  }
}
