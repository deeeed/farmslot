// Reads one worktree's Observable Work units for display (docs/specs/observable-work-v1.md §3.3,
// §6, §7). Strictly read-only: nothing here creates, locks or writes anything under the work root.
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import {
  NATIVE_SESSION_OBSERVABLE_WORK_CAPS,
  NATIVE_SESSION_WORK_HISTORY,
  type NativeSessionObservableWork,
  type NativeSessionWorkFreshness,
  normalizeNativeSessionObservableWork,
} from '@farmslot/protocol';

import {
  classifyWorkSnapshot,
  COMMAND_CAPTURE_FORMAT,
  commandCaptureResolver,
  findWorkUnit,
  isTerminalWorkState,
  ObservableWorkError,
  type ProofReport,
  type ProofTarget,
  unitEvidenceStore,
  verifyWorkProof,
  WORK_ID,
  type WorkProof,
  type WorkSnapshot,
  type WorkWatermark,
} from '../observable-work/index.js';

import { limiter } from './cwd-git.js';
import { currentTarget, type WorktreeIdentity } from './session-work-worktree.js';
import { NativeStderrCapture } from './stderr.js';

/** Unread units one pass takes, most recently touched first; the caller asks for the next pass. */
const MAX_PASS = 512;
/** Watched per worktree: open units, and directories still waiting for a readable snapshot. */
const MAX_OPEN_WATCHES = 16;
const MAX_AWAITED_WATCHES = 4;
/** Unit files read before other work of this process gets a turn. */
const READ_BATCH = 32;

const statsLimited = limiter(32);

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

/** Values too short to be a credential would blank ordinary words. */
const redactor = new NativeStderrCapture(
  Object.fromEntries(Object.entries(process.env).filter(([, value]) => (value?.length ?? 0) >= 8)),
);

/** Many lines for reading, without a credential or the home path. */
export function displayBlock(value: string): string {
  const home = homedir();
  const redacted = redactor.redact(value);
  return (home.length > 1 ? redacted.replaceAll(home, '~') : redacted).replace(
    /[^\P{Cc}\n\t]/gu,
    '',
  );
}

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

const unitTitle = (title: string): string =>
  displayText(title, NATIVE_SESSION_OBSERVABLE_WORK_CAPS.title) || 'Untitled work';

function summarize(
  { id, title, state, seq, at, plan, steps, ask, asks, proof }: WorkSnapshot,
  check: ProofCheck | undefined,
  {
    unitCount,
    revision = check?.revision,
    ended,
  }: { unitCount?: number; revision?: string; ended?: WorkSnapshot } = {},
): NativeSessionObservableWork | undefined {
  const caps = NATIVE_SESSION_OBSERVABLE_WORK_CAPS;
  const open = ask && ask.reply === undefined ? displayText(ask.text, caps.ask) : '';
  // Kept until its owner resolves it, so a reply does not make it another question.
  const question = state === 'blocked' && asks?.find(({ status }) => status === 'open')?.id;
  const freshness = check?.freshness ?? 'unverified';
  const named = steps?.map(({ id: stepId, title: stepTitle, status }, index) => ({
    id: stepId,
    status,
    title: displayText(stepTitle, caps.stepTitle) || `Step ${index + 1}`,
  }));
  const current = named
    ? named.find(({ status }) => status === 'in_progress')?.title
    : plan?.current && displayText(plan.current, caps.currentStep);
  return normalizeNativeSessionObservableWork({
    id,
    title: unitTitle(title),
    state,
    ...(plan ? { done: plan.done, total: plan.total } : {}),
    ...(current ? { currentStep: current } : {}),
    ...(named ? { steps: named } : {}),
    ...(open ? { ask: { text: open } } : {}),
    ...(question ? { question } : {}),
    ...(ended
      ? {
          ended: {
            id: ended.id,
            title: unitTitle(ended.title),
            state: ended.state,
            updatedAt: ended.at,
          },
        }
      : {}),
    verifiedPass: freshness === 'verified',
    ...(proof ? { freshness } : {}),
    ...(revision ? { headSha: revision.slice(0, 12) } : {}),
    updatedAt: at,
    seq,
    ...(unitCount === undefined ? {} : { unitCount }),
  });
}

/** One finished check, and what it was made against. */
interface ProofCheck {
  key: string;
  target?: string;
  evidence: string;
  report: ProofReport;
  freshness: NativeSessionWorkFreshness;
  /** The worktree's HEAD at the check. */
  revision?: string;
}

/** The same digest under another format, or for another commit, is another proof. */
const proofKey = ({ format, digest, headSha }: WorkProof) =>
  JSON.stringify([format, digest, headSha]);

/** Another format is never verified here, but the commit it names still tells a stale one. */
const isCheckable = ({ format, headSha }: WorkProof) =>
  format === COMMAND_CAPTURE_FORMAT || headSha !== undefined;

/** A pass counts only for the commit HEAD is on; a proof of another commit is stale. */
function freshnessOf(
  { headSha }: WorkProof,
  { verifiedPass, targetMatch }: ProofReport,
  target: ProofTarget | undefined,
): NativeSessionWorkFreshness {
  if (!target) return 'unverified';
  const moved = headSha === undefined ? targetMatch === 'mismatch' : headSha !== target.revision;
  if (moved) return 'stale';
  return verifiedPass ? 'verified' : 'unverified';
}

/** The unit a session shows, with what was checked of its proof. */
export interface ShownUnit {
  snapshot: WorkSnapshot;
  summary: NativeSessionObservableWork;
  report?: ProofReport;
}

/**
 * The accepted units of one root. Only its newest open and its newest finished unit can be a
 * session's current one, so only their proofs are kept checked; another's is when it is opened. HEAD
 * is followed while any of them has a proof, so a client knows when to open a past one again.
 */
export class WorktreeUnits {
  /** What was accepted of each unit, kept while its file is away: a rollback stays one (§3.3). */
  private readonly watermarks = new Map<string, WorkWatermark>();
  /** Undefined while a unit has no readable bytes, or bytes that are no valid successor. */
  private readonly known = new Map<string, WorkSnapshot | undefined>();
  private readonly seen = new Set<string>();
  /** When each unit in the root that ended as `done` did. */
  private readonly done = new Map<string, number>();
  /** The times in `done`, oldest first; rebuilt on the next count after one changed. */
  private doneTimes?: number[];
  /** Listed but not read yet, oldest first. */
  private unread: string[] = [];
  private readonly proofs = new Map<string, ProofCheck>();
  private target?: ProofTarget;

  constructor(public identity: WorktreeIdentity) {}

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
    return JSON.stringify([
      this.done.size,
      this.target?.revision,
      ...this.candidates().map(({ id, seq, proof }) => {
        const check = this.checked(id, proof);
        return [id, seq, check?.freshness, check?.revision];
      }),
    ]);
  }

  /** Whether any unit of the current list, past ones included, has a proof to hold against HEAD. */
  hasProof(): boolean {
    return this.accepted().some(({ proof }) => proof && isCheckable(proof));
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
      if (this.done.delete(id)) this.doneTimes = undefined;
    }
    const fresh = [...listed].filter((id) => !this.seen.has(id));
    for (const id of fresh) this.seen.add(id);
    this.unread.push(...(await this.oldestFirst(fresh)));
    const pass = this.unread.splice(-MAX_PASS);
    // A finished unit never changes; the shown one alone is read again, in case it is damaged.
    const settled = this.finished().slice(1);
    const past = new Set(settled.map(({ id }) => id));
    await this.read([...[...this.known.keys()].filter((id) => !past.has(id)), ...pass]);
    for (const { id } of this.finished().slice(NATIVE_SESSION_WORK_HISTORY)) this.known.delete(id);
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
      if (!['new', 'advanced', 'duplicate'].includes(observed.kind)) return undefined;
      const { snapshot } = observed;
      if (snapshot?.state === 'done' && this.done.get(id) !== snapshot.at) {
        this.done.set(id, snapshot.at);
        this.doneTimes = undefined;
      }
      return snapshot;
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
    if (!this.hasProof()) {
      // Nothing watches the target until the next proof, which has to read it again.
      this.target = undefined;
      return;
    }
    if (changed.target || !this.target) this.target = await currentTarget(this.identity);
    const { target } = this;
    const current = JSON.stringify(target);
    for (const { id, proof } of proven) {
      const last = this.proofs.get(id);
      const key = proofKey(proof);
      const same = last?.key === key && last.target === current;
      if (same && !changed.evidence) continue;
      const store = unitEvidenceStore(this.identity.root, id);
      const evidence = JSON.stringify(await evidenceState(store, proof.digest));
      if (same && last.evidence === evidence) continue;
      this.proofs.set(id, this.check(id, proof, target, evidence));
    }
  }

  private check(
    id: string,
    proof: WorkProof,
    target: ProofTarget | undefined,
    evidence: string,
  ): ProofCheck {
    const store = unitEvidenceStore(this.identity.root, id);
    const registry = new Map([[COMMAND_CAPTURE_FORMAT, commandCaptureResolver({ store })]]);
    const report = verifyWorkProof(proof, registry, target);
    return {
      key: proofKey(proof),
      target: JSON.stringify(target),
      evidence,
      report,
      freshness: freshnessOf(proof, report, target),
      ...(target ? { revision: target.revision } : {}),
    };
  }

  /** Only of the very proof that was checked: a replaced one is unverified until its own check. */
  private checked(id: string, proof: WorkSnapshot['proof']): ProofCheck | undefined {
    const check = this.proofs.get(id);
    return proof && check?.key === proofKey(proof) ? check : undefined;
  }

  private accepted(): WorkSnapshot[] {
    return [...this.known.values()]
      .flatMap((snapshot) => (snapshot ? [snapshot] : []))
      .sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
  }

  /** Finished units, newest first. */
  private finished(): WorkSnapshot[] {
    return this.accepted().filter(({ state }) => isTerminalWorkState(state));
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
      proof && isCheckable(proof) ? [{ id, proof }] : [],
    );
  }

  /**
   * The current unit, unless it was last touched before `since`: an earlier session's leftovers in
   * the same worktree are not this session's work.
   */
  shown(since = 0): ShownUnit | undefined {
    const snapshot = this.candidates().find(({ at }) => at >= since);
    if (!snapshot) return undefined;
    return this.show(snapshot, this.checked(snapshot.id, snapshot.proof), since);
  }

  /**
   * One unit by its id, read and checked now unless it is the current one, which is followed. The
   * same `since` applies: a unit of an earlier session is not this one's.
   */
  async opened(id: string, since = 0): Promise<ShownUnit | undefined> {
    const current = this.shown(since);
    if (current?.snapshot.id === id) return current;
    const snapshot = this.accept(id);
    if (!snapshot || snapshot.at < since) return undefined;
    const { proof } = snapshot;
    const check =
      proof && isCheckable(proof)
        ? this.check(id, proof, await currentTarget(this.identity), '')
        : undefined;
    return this.show(snapshot, check, since);
  }

  /** The newest units, the current one included, newest first. */
  history(since = 0): NativeSessionObservableWork[] {
    const units = this.accepted().filter(({ at }) => at >= since);
    const current = this.shown(since)?.snapshot;
    const newest = units.slice(0, NATIVE_SESSION_WORK_HISTORY);
    // An open unit can be older than that many finished ones, and is still the current one.
    if (current && !newest.includes(current)) newest.splice(-1, 1, current);
    return newest.flatMap((unit) => summarize(unit, this.checked(unit.id, unit.proof)) ?? []);
  }

  /** How many units ended as `done` since then. Only a shared root holds older ones. */
  private doneSince(since: number): number {
    if (!since) return this.done.size;
    const times = (this.doneTimes ??= [...this.done.values()].sort((a, b) => a - b));
    let low = 0;
    let high = times.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (times[middle]! < since) low = middle + 1;
      else high = middle;
    }
    return times.length - low;
  }

  private show(
    snapshot: WorkSnapshot,
    check: ProofCheck | undefined,
    since: number,
  ): ShownUnit | undefined {
    const unitCount = this.doneSince(since);
    const revision = check?.revision ?? this.target?.revision;
    const ended = isTerminalWorkState(snapshot.state)
      ? undefined
      : this.finished().find(({ at }) => at >= since);
    const summary = summarize(snapshot, check, { unitCount, revision, ended });
    return summary && { snapshot, summary, ...(check ? { report: check.report } : {}) };
  }

  summary(since = 0): NativeSessionObservableWork | undefined {
    return this.shown(since)?.summary;
  }
}
