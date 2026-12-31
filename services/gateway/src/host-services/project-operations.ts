// project-operations.ts: farm imports and updates (ADR-089). The engine runs in a detached child, so
// an operation survives a gateway restart; its directory holds everything needed to pick it up.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';

import {
  Events,
  type ProjectChildEvent,
  type ProjectOperation,
  type ProjectOperationError,
  type ProjectOperationStepPayload,
} from '@farmslot/protocol';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { GatewayMethodError } from '../core/method-error.js';

import {
  type GroupExit,
  type GuardTiming,
  ProcessGroupGuard,
  processStartedAt,
  writeAtomic,
} from './process-guard.js';
import {
  type ChildRequest,
  readChildProgress,
  startProjectChild,
  watchChildProgress,
} from './project-child.js';

const MINUTE = 60_000;
/** A plan may wait ten minutes for another onboarding command; an apply runs project setup. */
const TIMEOUT_MS = { planning: 15 * MINUTE, applying: 120 * MINUTE } as const;
/** The engine keeps a plan's content as long. */
const KEEP_MS = 24 * 60 * MINUTE;
const SWEEP_EVERY_MS = 60 * MINUTE;
const RECORD = 'record.json';
const TASK = 'task-';

interface OperationRecord {
  operation: ProjectOperation;
  /** The running child. */
  child?: { pgid: number; startedAt?: string; deadline: string };
}

export interface ProjectOperationsOptions {
  root?: string;
  timing?: GuardTiming;
  broadcast?: (event: string, payload: unknown) => void;
  /** The files of the farm may have changed: drop caches, refresh, tell clients. */
  onFarmChanged?: () => void;
  /** Why no import or update may start now. */
  blocked?: () => string | undefined;
}

export type NewOperation = Pick<ProjectOperation, 'operationId' | 'kind' | 'source'>;

const running = ({ state }: ProjectOperation) => state === 'planning' || state === 'applying';

export class ProjectOperations {
  private readonly records = new Map<string, OperationRecord>();
  private readonly watches = new Map<string, { guard: ProcessGroupGuard; files: fs.FSWatcher }>();
  private readonly root: string;
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly options: ProjectOperationsOptions = {}) {
    this.root = options.root ?? path.join(farmslotHome(), 'state', 'project-operations');
  }

  private dir = (operationId: string) => path.join(this.root, operationId);

  /** Load what an earlier gateway left, and follow a child that is still running. */
  start(): void {
    this.sweep();
    this.sweeper = setInterval(() => this.sweep(), SWEEP_EVERY_MS);
    this.sweeper.unref();
    for (const name of fs.existsSync(this.root) ? fs.readdirSync(this.root) : []) {
      const file = path.join(this.dir(name), RECORD);
      if (!fs.existsSync(file)) continue;
      const record = JSON.parse(fs.readFileSync(file, 'utf-8')) as OperationRecord;
      this.records.set(name, record);
      if (!record.child) continue;
      const guard = new ProcessGroupGuard(
        record.child.pgid,
        (exit) => this.settle(record, exit),
        this.options.timing,
      );
      this.watch(record, guard);
      guard.adopt(Date.parse(record.child.deadline), Date.now, record.child.startedAt);
    }
  }

  /** Stop following. Children keep running for the next gateway process. */
  stop(): void {
    clearInterval(this.sweeper);
    for (const { guard, files } of this.watches.values()) {
      guard.dispose();
      files.close();
    }
    this.watches.clear();
  }

  find(operationId: string): ProjectOperation | undefined {
    const record = this.records.get(operationId);
    const expired =
      record && !record.child && Date.now() - Date.parse(record.operation.updatedAt) >= KEEP_MS;
    return expired ? undefined : record?.operation;
  }

  get active(): ProjectOperation | undefined {
    return [...this.records.values()].map(({ operation }) => operation).find(running);
  }

  /** An apply is replacing this project's files, so nothing may start work on it. */
  holds(project: string): boolean {
    const { active } = this;
    return (
      active?.state === 'applying' &&
      Boolean(active.plan?.projects.some(({ name }) => name === project))
    );
  }

  private assertFree(operationId: string): void {
    const { active } = this;
    const reason =
      this.options.blocked?.() ??
      (active && active.operationId !== operationId
        ? `another ${active.kind} is running; wait for it to finish`
        : undefined);
    if (reason) throw new GatewayMethodError('PROJECT_BUSY', reason);
  }

  /** The directory of a new operation, for an upload the child reads. */
  open({ operationId }: NewOperation): string {
    this.assertFree(operationId);
    this.sweep();
    const dir = this.dir(operationId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  plan(
    { operationId, kind, source }: NewOperation,
    request: Extract<ChildRequest, { kind: 'plan' }>['request'],
  ): ProjectOperation {
    this.assertFree(operationId);
    const now = new Date().toISOString();
    const record: OperationRecord = {
      operation: {
        operationId,
        kind,
        state: 'planning',
        source,
        steps: [],
        startedAt: now,
        updatedAt: now,
      },
    };
    const operation = this.launch(record, 'planning', { kind: 'plan', operationId, request });
    this.records.set(operationId, record);
    return operation;
  }

  apply(
    operationId: string,
    options: Omit<Extract<ChildRequest, { kind: 'apply' }>, 'kind' | 'operationId'>,
  ): ProjectOperation {
    const record = this.records.get(operationId);
    if (!record) throw operationMissing();
    const { operation } = record;
    // A second click, or a client that lost the first answer.
    if (['applying', 'done', 'partial'].includes(operation.state)) return operation;
    if (operation.state !== 'planned' || options.planId !== operation.plan?.planId)
      throw new GatewayMethodError('PLAN_STALE', 'this plan is no longer current; review again');
    this.assertFree(operationId);
    return this.launch(record, 'applying', { kind: 'apply', operationId, ...options });
  }

  private launch(
    record: OperationRecord,
    state: 'planning' | 'applying',
    request: ChildRequest,
  ): ProjectOperation {
    const { operationId } = record.operation;
    let lost: string | undefined;
    const guard = startProjectChild(
      this.dir(operationId),
      request,
      TIMEOUT_MS[state],
      (exit) => this.settle(record, exit, lost),
      this.options.timing,
    );
    const deadline = new Date(Date.now() + TIMEOUT_MS[state]).toISOString();
    record.child = { pgid: guard.pgid, deadline };
    const { error: _error, activity: _activity, ...operation } = record.operation;
    record.operation = { ...operation, state, steps: [] };
    try {
      record.child.startedAt = processStartedAt(guard.pgid);
      this.watch(record, guard);
      this.save(record);
    } catch (error) {
      // A child nobody can follow may not go on. The operation stays active until it has ended.
      lost = error instanceof Error ? error.message : String(error);
      console.error(`[project-operations] stopping ${operationId}:`, error);
      guard.terminate();
    }
    this.broadcast(record);
    return record.operation;
  }

  private watch(record: OperationRecord, guard: ProcessGroupGuard): void {
    const { operationId } = record.operation;
    const files = watchChildProgress(this.dir(operationId), () => {
      if (!record.child) return;
      const { steps, activity } = readChildProgress(this.dir(operationId));
      const { activity: _activity, ...operation } = record.operation;
      record.operation = { ...operation, steps, ...(activity ? { activity } : {}) };
      this.broadcast(record);
    });
    this.watches.set(operationId, { guard, files });
  }

  private settle(record: OperationRecord, exit: GroupExit, lost?: string): void {
    const { operationId } = record.operation;
    this.watches.get(operationId)?.files.close();
    this.watches.delete(operationId);
    const applying = record.operation.state === 'applying';
    const { steps, outcome } = readChildProgress(this.dir(operationId));
    const { activity: _activity, ...operation } = record.operation;
    delete record.child;
    record.operation = {
      ...operation,
      steps,
      ...(lost
        ? { state: 'failed', error: { code: 'OPERATION_FAILED', message: `stopped: ${lost}` } }
        : outcomeOf(operation, outcome, exit)),
    };
    try {
      this.save(record);
    } catch (error) {
      // The answer stands in memory, and a restart reads the same outcome from the events file.
      console.error(`[project-operations] could not record ${operationId}:`, error);
    }
    this.broadcast(record);
    // Also after a failure: an apply that stopped halfway has already changed files.
    if (applying) this.options.onFarmChanged?.();
  }

  private save(record: OperationRecord): void {
    record.operation = { ...record.operation, updatedAt: new Date().toISOString() };
    writeAtomic(path.join(this.dir(record.operation.operationId), RECORD), record);
  }

  private broadcast({ operation }: OperationRecord): void {
    const { operationId, state, steps, activity, updatedAt } = operation;
    const payload: ProjectOperationStepPayload = {
      operationId,
      state,
      steps,
      ...(activity ? { activity } : {}),
      updatedAt,
    };
    this.options.broadcast?.(Events.PROJECT_OPERATION_STEP, payload);
  }

  /** Run one short command to its end. Its directory goes with it. */
  async run<T>(
    request: (dir: string) => ChildRequest,
    timeoutMs: number,
    read: (outcome: ProjectChildEvent, dir: string) => T,
  ): Promise<T> {
    const dir = path.join(this.root, `${TASK}${randomUUID()}`);
    try {
      const exit = await new Promise<GroupExit>((done) => {
        startProjectChild(dir, request(dir), timeoutMs, done, this.options.timing);
      });
      const { outcome } = readChildProgress(dir);
      if (!outcome || outcome.type === 'error') {
        const { code, message, runs } = failure(outcome, exit);
        throw new GatewayMethodError(code, message, runs ? { details: { runs } } : undefined);
      }
      return read(outcome, dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private sweep(): void {
    for (const name of fs.existsSync(this.root) ? fs.readdirSync(this.root) : []) {
      const stat = fs.statSync(this.dir(name), { throwIfNoEntry: false });
      const known = this.records.get(name);
      if (!stat || known?.child || Date.now() - stat.mtimeMs < KEEP_MS) continue;
      fs.rmSync(this.dir(name), { recursive: true, force: true });
      this.records.delete(name);
    }
  }
}

export const operationMissing = () =>
  new GatewayMethodError(
    'OPERATION_NOT_FOUND',
    'this import or update is unknown or expired; start again',
  );

function failure(
  outcome: ProjectChildEvent | undefined,
  { code, signal, timedOut }: GroupExit,
): ProjectOperationError {
  if (outcome?.type === 'error') return outcome.error;
  const how = timedOut
    ? 'ran out of time and was stopped'
    : `stopped before it finished (${signal ?? (code === null ? 'no exit code' : `exit ${code}`)})`;
  return {
    code: 'OPERATION_FAILED',
    message: `the import command ${how}; child.log in the gateway's state/project-operations directory has its output`,
  };
}

function outcomeOf(
  { state, plan }: ProjectOperation,
  outcome: ProjectChildEvent | undefined,
  exit: GroupExit,
): Partial<ProjectOperation> {
  if (outcome?.type === 'planned') return { state: 'planned', plan: outcome.plan };
  if (outcome?.type === 'applied')
    return {
      state: outcome.result.failures.length > 0 ? 'partial' : 'done',
      result: outcome.result,
    };
  const error = failure(outcome, exit);
  // A busy project is refused before anything changes, so the same plan can be tried again. Any
  // other failure may have used up the plan's content.
  const retry = state === 'applying' && plan && error.code === 'PROJECT_BUSY';
  return { state: retry ? 'planned' : 'failed', error };
}
