import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { NativeSessionReadResult, NativeSessionSummary } from '@farmslot/protocol';
import {
  type NativeContextFillMetrics,
  resolveNativeSessionContextFill,
} from '@farmslot/protocol/client-cache';
import {
  actionableNativeSessionHealth,
  buildCompactSlashPrompt,
  buildNativeSessionHandoverBrief,
  evaluateNativeSessionInfoHealth,
  NATIVE_SESSION_HEALTH_POLICY_KEYS,
  nativeSessionHealthAction,
  type NativeSessionHealthEvaluation,
  type NativeSessionHealthPolicy,
  nativeSessionHealthTurnKey,
  resolveNativeSessionHealthPolicy,
} from '@farmslot/protocol/native-session-models';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { onAnyNativeSessionChange } from '../../resources/native-session-changes.js';
import { ownsLocalNativeProfile } from '../../security/native-owner.js';

/** The slice of the native client the monitor uses. */
export interface NativeSessionHealthSource {
  list(owner: string): Promise<NativeSessionSummary[]>;
  read(owner: string, id: string, after?: number, limit?: number): Promise<NativeSessionReadResult>;
  send(owner: string, id: string, commandId: string, text: string): Promise<unknown>;
}

export interface NativeSessionHygieneDecision {
  sessionId: string;
  turnKey: string;
  action: 'compact' | 'handover';
  evaluation: NativeSessionHealthEvaluation;
}

/**
 * Long-running Lead and pinned chats are standalone sessions; workers belong to their run's
 * lifecycle. Only an idle session with nothing queued is acted on, so no turn is cut into.
 */
export function isHygieneCandidate(session: NativeSessionSummary): boolean {
  return !session.workerManaged && session.state === 'idle' && !session.queuedCount;
}

/** Decide one session from its summary and the context fill of its latest turn. */
export function planNativeSessionHygiene(
  session: NativeSessionSummary,
  fillPercent: number | undefined,
  policy: NativeSessionHealthPolicy,
  now: number,
): NativeSessionHygieneDecision | undefined {
  // Warnings are the banner's job; the gateway acts only on a critical context or journal, never on
  // age or spend.
  const evaluation = actionableNativeSessionHealth(
    evaluateNativeSessionInfoHealth(session, fillPercent, now, policy),
  );
  if (evaluation.tone !== 'critical') return undefined;
  const action = nativeSessionHealthAction(evaluation, session);
  if (action === 'none') return undefined;
  return {
    sessionId: session.id,
    turnKey: nativeSessionHealthTurnKey(session),
    action,
    evaluation,
  };
}

/** `FARMSLOT_NATIVE_HEALTH_POLICY` is a JSON object of threshold overrides. */
export function nativeSessionHealthPolicyFromEnv(
  raw: string | undefined,
): NativeSessionHealthPolicy {
  if (!raw?.trim()) return resolveNativeSessionHealthPolicy();
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('FARMSLOT_NATIVE_HEALTH_POLICY must be a JSON object');
  const overrides: Partial<NativeSessionHealthPolicy> = {};
  for (const [key, value] of Object.entries(parsed)) {
    const known = NATIVE_SESSION_HEALTH_POLICY_KEYS.find((candidate) => candidate === key);
    if (!known || typeof value !== 'number')
      throw new Error(`FARMSLOT_NATIVE_HEALTH_POLICY has an unknown or non-numeric key: ${key}`);
    overrides[known] = value;
  }
  return resolveNativeSessionHealthPolicy(overrides);
}

const WAKE_DEBOUNCE_MS = 2_000;
/** Pages followed to the end of the latest turn; its last usage sample sits there. */
const MAX_TURN_PAGES = 10;
const TURN_PAGE_LIMIT = 500;

export interface NativeSessionHealthMonitorOptions {
  policy: NativeSessionHealthPolicy;
  /** Send runner-native compaction automatically; briefs are always written. */
  autoCompact: boolean;
  /** Where handover briefs are written, one file per session. */
  handoverDir: string;
  /** Whether this owner still owns the local native host; checked again before each action. */
  ownsLocalHost: (ownerId: string) => boolean;
  now?: () => number;
}

/**
 * Applies the session health policy to standalone sessions when the gateway hears they changed.
 * Each session is evaluated once per completed turn, with one bounded latest-turn read.
 */
export class NativeSessionHealthMonitor {
  /** Last evaluated turn per session; pruned to the sessions still listed. */
  private readonly evaluated = new Map<string, string>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly running = new Map<string, Promise<NativeSessionHygieneDecision[]>>();

  constructor(
    private readonly source: NativeSessionHealthSource,
    private readonly options: NativeSessionHealthMonitorOptions,
  ) {}

  /** Coalesce a burst of change wakeups for one owner into one check. */
  wake(ownerId: string): void {
    // Removing the local owner also wakes us; a retired owner gets no automatic action.
    if (this.pending.has(ownerId) || !this.options.ownsLocalHost(ownerId)) return;
    const timer = setTimeout(() => {
      this.pending.delete(ownerId);
      this.check(ownerId).catch((error: unknown) => {
        // A failed check retries on the next change wakeup; report it, never act on partial data.
        console.error(
          `[native-health] check failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, WAKE_DEBOUNCE_MS);
    timer.unref?.();
    this.pending.set(ownerId, timer);
  }

  check(ownerId: string): Promise<NativeSessionHygieneDecision[]> {
    const current = this.running.get(ownerId);
    if (current) return current;
    const next = this.checkOnce(ownerId).finally(() => this.running.delete(ownerId));
    this.running.set(ownerId, next);
    return next;
  }

  dispose(): void {
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }

  private async checkOnce(ownerId: string): Promise<NativeSessionHygieneDecision[]> {
    const sessions = await this.source.list(ownerId);
    const listed = new Set(sessions.map((session) => session.id));
    for (const id of this.evaluated.keys()) if (!listed.has(id)) this.evaluated.delete(id);
    const decisions: NativeSessionHygieneDecision[] = [];
    for (const session of sessions) {
      if (!isHygieneCandidate(session)) continue;
      const turnKey = nativeSessionHealthTurnKey(session);
      if (this.evaluated.get(session.id) === turnKey) continue;
      const decision = await this.decide(ownerId, session);
      if (decision) {
        decisions.push(decision);
        await this.apply(ownerId, session, decision);
      }
      // Only a completed check settles this turn; a failed read or action retries on the next wake.
      this.evaluated.set(session.id, turnKey);
    }
    return decisions;
  }

  /**
   * Read the latest turn's indexed context sample, falling back to bounded paging on older hosts.
   * Only skip the read for a session that cannot compact and whose critical journal is already due
   * for handover; age and spend never are.
   */
  private async decide(
    ownerId: string,
    session: NativeSessionSummary,
  ): Promise<NativeSessionHygieneDecision | undefined> {
    const now = this.options.now?.() ?? Date.now();
    const { policy } = this.options;
    if (session.capabilities.contextCompaction !== true) {
      const fromSummary = planNativeSessionHygiene(session, undefined, policy, now);
      if (fromSummary) return fromSummary;
    }
    let fill: NativeContextFillMetrics | null = null;
    let page = await this.source.read(ownerId, session.id, 0, -1);
    // The usage sample can be thousands of events past the first page. New hosts index it
    // while folding the journal. A sample from a previous turn is behind this page's cursor.
    const sequence = page.analytics?.lastContextSequence;
    if (page.hasMore && sequence && sequence > page.cursor) {
      const sample = await this.source.read(ownerId, session.id, sequence - 1, 1);
      fill = resolveNativeSessionContextFill(sample.session, sample.events);
      return planNativeSessionHygiene(session, fill?.fillPercent, policy, now);
    }
    for (let pages = 1; ; pages++) {
      fill = resolveNativeSessionContextFill(page.session ?? session, page.events, fill);
      if (!page.hasMore || pages >= MAX_TURN_PAGES) break;
      page = await this.source.read(ownerId, session.id, page.cursor, TURN_PAGE_LIMIT);
    }
    return planNativeSessionHygiene(session, fill?.fillPercent, policy, now);
  }

  private async apply(
    ownerId: string,
    session: NativeSessionSummary,
    decision: NativeSessionHygieneDecision,
  ): Promise<void> {
    if (!this.options.ownsLocalHost(ownerId)) return;
    if (decision.action === 'compact' && this.options.autoCompact) {
      // One command ID per turn: a retried wakeup replays the same command instead of a second one.
      await this.source.send(
        ownerId,
        session.id,
        `health-compact:${decision.turnKey}`,
        buildCompactSlashPrompt('', { supportsNativeCompaction: true }),
      );
      console.info(`[native-health] compacting ${session.id}: ${reasonOf(decision)}`);
      // Compaction does not shrink a critical journal; the brief still covers that.
      if (!decision.evaluation.signals.some((s) => s.tone === 'critical' && s.kind === 'journal'))
        return;
    }
    mkdirSync(this.options.handoverDir, { recursive: true, mode: 0o700 });
    const file = join(this.options.handoverDir, `${session.id}.md`);
    writeFileSync(file, `${buildNativeSessionHandoverBrief(session, decision.evaluation)}\n`, {
      mode: 0o600,
    });
    console.info(
      `[native-health] handover brief for ${session.id} (${reasonOf(decision)}): ${file}`,
    );
  }
}

function reasonOf(decision: NativeSessionHygieneDecision): string {
  return decision.evaluation.signals.map((signal) => signal.label).join(', ');
}

/**
 * Start the monitor on the gateway's own native host. A validation stack
 * (`FARMSLOT_DISABLE_ORCHESTRATION=1`) and `FARMSLOT_NATIVE_HEALTH_AUTO=0` still write briefs but
 * never send compaction.
 */
export function startNativeSessionHealthMonitor(source: NativeSessionHealthSource): () => void {
  const monitor = new NativeSessionHealthMonitor(source, {
    policy: nativeSessionHealthPolicyFromEnv(process.env.FARMSLOT_NATIVE_HEALTH_POLICY),
    autoCompact:
      process.env.FARMSLOT_DISABLE_ORCHESTRATION !== '1' &&
      process.env.FARMSLOT_NATIVE_HEALTH_AUTO !== '0',
    handoverDir: join(farmslotHome(), 'state', 'native-session-handovers'),
    ownsLocalHost: (ownerId) => ownsLocalNativeProfile(ownerId),
  });
  const stop = onAnyNativeSessionChange((nodeId, ownerId) => {
    if (nodeId === 'local') monitor.wake(ownerId);
  });
  return () => {
    stop();
    monitor.dispose();
  };
}
