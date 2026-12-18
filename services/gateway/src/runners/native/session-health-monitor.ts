import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { NativeSessionReadResult, NativeSessionSummary } from '@farmslot/protocol';
import { resolveNativeSessionContextFill } from '@farmslot/protocol/client-cache';
import {
  buildCompactSlashPrompt,
  buildNativeSessionHandoverBrief,
  evaluateNativeSessionInfoHealth,
  nativeSessionHealthAction,
  type NativeSessionHealthEvaluation,
  type NativeSessionHealthPolicy,
  nativeSessionHealthTurnKey,
  resolveNativeSessionHealthPolicy,
} from '@farmslot/protocol/native-session-models';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { onAnyNativeSessionChange } from '../../resources/native-session-changes.js';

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
  const evaluation = evaluateNativeSessionInfoHealth(session, fillPercent, now, policy);
  // Warnings are the banner's job; the gateway acts only on a critical breach.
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

const POLICY_KEYS = [
  'contextWarnPercent',
  'contextCriticalPercent',
  'journalWarnBytes',
  'journalCriticalBytes',
  'costWarnUsd',
  'costCriticalUsd',
  'ageWarnHours',
  'ageCriticalHours',
] as const satisfies ReadonlyArray<keyof NativeSessionHealthPolicy>;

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
    const known = POLICY_KEYS.find((candidate) => candidate === key);
    if (!known || typeof value !== 'number')
      throw new Error(`FARMSLOT_NATIVE_HEALTH_POLICY has an unknown or non-numeric key: ${key}`);
    overrides[known] = value;
  }
  return resolveNativeSessionHealthPolicy(overrides);
}

const WAKE_DEBOUNCE_MS = 2_000;

export interface NativeSessionHealthMonitorOptions {
  policy: NativeSessionHealthPolicy;
  /** Send runner-native compaction automatically; briefs are always written. */
  autoCompact: boolean;
  /** Where handover briefs are written, one file per session. */
  handoverDir: string;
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
    if (this.pending.has(ownerId)) return;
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
      this.evaluated.set(session.id, turnKey);
      const page = await this.source.read(ownerId, session.id, 0, -1);
      const fill = resolveNativeSessionContextFill(page.session ?? session, page.events);
      const now = this.options.now?.() ?? Date.now();
      const decision = planNativeSessionHygiene(
        session,
        fill?.fillPercent,
        this.options.policy,
        now,
      );
      if (!decision) continue;
      decisions.push(decision);
      await this.apply(ownerId, session, decision);
    }
    return decisions;
  }

  private async apply(
    ownerId: string,
    session: NativeSessionSummary,
    decision: NativeSessionHygieneDecision,
  ): Promise<void> {
    if (decision.action === 'compact' && this.options.autoCompact) {
      // One command ID per turn: a retried wakeup replays the same command instead of a second one.
      await this.source.send(
        ownerId,
        session.id,
        `health-compact:${decision.turnKey}`,
        buildCompactSlashPrompt('', { supportsNativeCompaction: true }),
      );
      console.info(`[native-health] compacting ${session.id}: ${reasonOf(decision)}`);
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
  });
  const stop = onAnyNativeSessionChange((nodeId, ownerId) => {
    if (nodeId === 'local') monitor.wake(ownerId);
  });
  return () => {
    stop();
    monitor.dispose();
  };
}
