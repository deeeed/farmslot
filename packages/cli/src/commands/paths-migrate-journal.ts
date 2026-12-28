/**
 * The migration journal: one JSON record per line. The plan is written once, then each state
 * change is appended, so neither its size nor its cost per step grows with the number of steps.
 */
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';

import {
  assertUnredirected,
  atomicFile,
  children,
  contentIdentity,
  type FileIdentity,
  fileLines,
  info,
} from './paths-migrate-io.js';
import type { MigrationPlan, MigrationStep, MoveStep } from './paths-migrate-plan.js';
import { json, record } from './paths-migrate-rewrite.js';

const FORMAT = 'farmslot-paths-migration';
/** Inventory entries per line: a tree can hold millions of files. */
const INVENTORY_ROWS = 1000;
const STATUSES = ['planned', 'applying', 'complete', 'rolling-back', 'rolled-back'];

type StepState = Partial<
  Pick<MigrationStep, 'status' | 'backup'> & Pick<MoveStep, 'phase' | 'rollbackPhase'>
>;
export type JournalEvent =
  | { event: 'status'; status: MigrationPlan['status'] }
  | { event: 'directory'; path: string }
  | { event: 'step'; index: number; state: StepState };

function applyEvent(plan: MigrationPlan, event: JournalEvent): void {
  if (event.event === 'status') plan.status = event.status;
  else if (event.event === 'directory') plan.createdDirs.push(event.path);
  else Object.assign(plan.steps[event.index], event.state);
}

export function* journalLines(plan: MigrationPlan): Generator<string> {
  const { steps, ...header } = plan;
  yield JSON.stringify({ format: FORMAT, stepCount: steps.length, ...header }) + '\n';
  for (const step of steps) {
    if (step.kind !== 'move') {
      yield JSON.stringify({ step }) + '\n';
      continue;
    }
    const { expected, ...move } = step;
    yield JSON.stringify({ step: move }) + '\n';
    let entries: [string, FileIdentity][] = [];
    for (const name of Object.keys(expected)) {
      entries.push([name, expected[name]]);
      if (entries.length < INVENTORY_ROWS) continue;
      yield JSON.stringify({ inventory: entries }) + '\n';
      entries = [];
    }
    if (entries.length) yield JSON.stringify({ inventory: entries }) + '\n';
  }
}
async function* journalBytes(plan: MigrationPlan): AsyncGenerator<Buffer> {
  let pending = '';
  for (const line of journalLines(plan)) {
    pending += line;
    if (pending.length < 1 << 20) continue;
    yield Buffer.from(pending);
    pending = '';
  }
  if (pending) yield Buffer.from(pending);
}
export async function writeJournal(plan: MigrationPlan): Promise<void> {
  await atomicFile(plan.journal, journalBytes(plan));
}

/** The open journal of a running migration. Every state change goes through `record`. */
export class MigrationJournal {
  private constructor(
    private readonly plan: MigrationPlan,
    private readonly handle: FileHandle,
  ) {}
  static async open(plan: MigrationPlan): Promise<MigrationJournal> {
    await writeJournal(plan);
    return new MigrationJournal(plan, await open(plan.journal, 'a'));
  }
  /**
   * Only an applied step may skip the sync: losing that record replays a step that detects its
   * own result, and the next step's synced record flushes it before anything else changes.
   */
  async record(event: JournalEvent, sync = true): Promise<void> {
    applyEvent(this.plan, event);
    await this.handle.appendFile(JSON.stringify(event) + '\n');
    if (sync) await this.handle.sync();
  }
  close(): Promise<void> {
    return this.handle.close();
  }
}

const absolute = (value: unknown): value is string =>
  typeof value === 'string' && path.isAbsolute(value);
const isIdentity = (value: unknown): boolean =>
  record(value) && typeof value.bytes === 'number' && typeof value.digest === 'string';
function isContent(value: unknown): boolean {
  if (!record(value)) return false;
  if (value.kind === 'inline') return typeof value.body === 'string';
  if (value.kind === 'document') return absolute(value.source);
  return value.kind === 'manifest' && Array.isArray(value.inputs) && value.inputs.every(absolute);
}
function isRelinks(value: unknown, expected: unknown): boolean {
  if (value === undefined) return true;
  if (!record(value) || !record(expected)) return false;
  return Object.entries(value).every(
    ([name, text]) => typeof text === 'string' && record(expected[name]),
  );
}
/** Reject unknown steps before performing any I/O from them. */
function assertStep(step: unknown): asserts step is MigrationStep {
  if (!record(step) || !absolute(step.target)) throw new Error('Invalid migration step');
  if (step.kind === 'write') {
    if (
      !isIdentity(step.after) ||
      !isContent(step.content) ||
      typeof step.mode !== 'number' ||
      (step.before !== undefined && !isIdentity(step.before))
    )
      throw new Error('Invalid migration rewrite');
  } else if (step.kind === 'symlink') {
    if (typeof step.before !== 'string' || typeof step.body !== 'string')
      throw new Error('Invalid migration symlink');
  } else if (step.kind === 'move') {
    if (
      !absolute(step.source) ||
      !['copy', 'rename'].includes(String(step.method)) ||
      !record(step.expected) ||
      (step.linksOnly !== undefined && (step.linksOnly !== true || step.method !== 'rename')) ||
      !isRelinks(step.relinks, step.expected)
    )
      throw new Error('Invalid migration move');
  } else throw new Error('Invalid migration step kind');
}
function assertPlan(value: unknown): asserts value is MigrationPlan {
  if (
    !record(value) ||
    value.version !== 2 ||
    !['sourceHome', 'targetHome', 'journal', 'dataRoot', 'id'].every(
      (key) => typeof value[key] === 'string',
    ) ||
    !record(value.legacy) ||
    !['mappings', 'conflicts', 'createdDirs', 'sourceDirs', 'steps'].every((key) =>
      Array.isArray(value[key]),
    ) ||
    !STATUSES.includes(String(value.status))
  )
    throw new Error('Invalid migration journal');
  for (const mapping of Array.isArray(value.mappings) ? value.mappings : [])
    if (
      !record(mapping) ||
      typeof mapping.source !== 'string' ||
      typeof mapping.target !== 'string'
    )
      throw new Error('Invalid migration mapping');
  for (const step of Array.isArray(value.steps) ? value.steps : []) assertStep(step);
}
function assertEvent(value: Record<string, unknown>, steps: number): asserts value is JournalEvent {
  const valid =
    value.event === 'status'
      ? STATUSES.includes(String(value.status))
      : value.event === 'directory'
        ? absolute(value.path)
        : value.event === 'step' &&
          record(value.state) &&
          Number.isInteger(value.index) &&
          Number(value.index) >= 0 &&
          Number(value.index) < steps;
  if (!valid) throw new Error('Invalid migration journal event');
}

interface LegacyWriteStep {
  body?: unknown;
  before?: unknown;
}
/** Journals written before the line format embed both versions of every rewritten document. */
async function upgrade(value: unknown): Promise<unknown> {
  if (!record(value) || value.version !== 1 || !Array.isArray(value.steps)) return value;
  const identity = async function* (body: string) {
    yield Buffer.from(body);
  };
  const steps: unknown[] = [];
  for (const step of value.steps) {
    if (!record(step) || step.kind !== 'write') {
      steps.push(step);
      continue;
    }
    const { body, before, ...rest }: Record<string, unknown> & LegacyWriteStep = step;
    if (typeof body !== 'string' || (before !== undefined && typeof before !== 'string'))
      throw new Error('Invalid migration rewrite');
    steps.push({
      ...rest,
      ...(before === undefined ? {} : { before: await contentIdentity(identity(before)) }),
      after: await contentIdentity(identity(body)),
      content: { kind: 'inline', body },
    });
  }
  const { home, ...rest } = value;
  const legacy = record(value.legacy) ? value.legacy : {};
  return {
    ...rest,
    version: 2,
    sourceHome: home,
    targetHome: home,
    farmRoot: record(legacy.code) ? legacy.code.checkout : undefined,
    runArchiveRoot: record(legacy.data) ? legacy.data.runArchive : undefined,
    gatewayPort: Number(process.env.GATEWAY_PORT) || 7777,
    sourceDirs: [],
    steps,
  };
}
function header(line: Buffer): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line.toString('utf8'));
    return record(value) && value.format === FORMAT ? value : undefined;
  } catch (error) {
    // The first line of an indented version 1 document is not JSON by itself.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
export async function readJournal(file: string): Promise<MigrationPlan> {
  let plan: Record<string, unknown> | undefined;
  let stepCount = 0;
  const steps: Record<string, unknown>[] = [];
  const events: JournalEvent[] = [];
  let previous: Buffer | undefined;
  // The segment after the last newline is empty, or an append that a crash cut short.
  for await (const line of fileLines(file)) {
    const complete = previous;
    previous = line;
    if (!complete) continue;
    if (!plan) {
      const found = header(complete);
      if (!found) break;
      const { format: _format, stepCount: count, ...rest } = found;
      plan = rest;
      stepCount = Number(count);
      continue;
    }
    const row: unknown = JSON.parse(complete.toString('utf8'));
    if (!record(row)) throw new Error(`Invalid migration journal: ${file}`);
    if (record(row.step)) {
      if (row.step.kind === 'move') row.step.expected = {};
      steps.push(row.step);
    } else if (Array.isArray(row.inventory)) {
      const expected = steps.at(-1)?.expected;
      if (!record(expected)) throw new Error(`Invalid migration journal: ${file}`);
      for (const [name, entry] of row.inventory) expected[name] = entry;
    } else {
      assertEvent(row, steps.length);
      events.push(row);
    }
  }
  const value: unknown = plan ? { ...plan, steps } : await upgrade(await json(file));
  assertPlan(value);
  if (plan && steps.length !== stepCount) throw new Error(`Incomplete migration journal: ${file}`);
  for (const event of events) applyEvent(value, event);
  return value;
}
async function newestJournal(home: string): Promise<string | undefined> {
  return (await children(path.join(home, 'backups')))
    .filter((entry) => /^migrate-.*\.json$/.test(path.basename(entry)))
    .at(-1);
}
/** Changes whenever a process starts or continues a migration into this home. */
export async function journalStamp(home: string): Promise<string> {
  const file = await newestJournal(home);
  const value = file ? await info(file) : undefined;
  return value ? [file, value.ino, value.size, value.mtimeMs].join(':') : '';
}
/** The newest journal kept in the home a migration produces. */
export async function latestJournal(home: string): Promise<MigrationPlan | undefined> {
  const file = await newestJournal(home);
  if (!file) return undefined;
  await assertUnredirected(file);
  const plan = await readJournal(file);
  if (plan.targetHome !== home) throw new Error(`Migration journal home differs: ${file}`);
  if (plan.journal !== file) throw new Error(`Migration journal location differs: ${file}`);
  return plan;
}
