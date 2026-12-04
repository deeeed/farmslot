import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import {
  type NativeApprovalMode,
  type NativeChatAttachmentInput,
  type NativeCommandObservation,
  type NativeCommandReceipt,
  type NativeContextCompactionRecord,
  type NativeContextCompactionRequest,
  nativeMultimodalCapabilities,
  type NativeProfileInfo,
  type NativeSessionArchiveReceipt,
  type NativeSessionAttachmentUploadResult,
  type NativeSessionCreateParams,
  type NativeSessionEnsureParams,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeSessionRequester,
  type NativeSessionResponse,
  type NativeSessionSendResult,
  type NativeToolDiff,
  type NativeTurnChanges,
  normalizeNativeSessionName,
} from '@farmslot/protocol';
import { appendToolOutputTail, MAX_TOOL_OUTPUT_DELTA_BYTES } from '@farmslot/protocol/client-cache';
import { nativeStructuredResult } from '@farmslot/protocol/recipe/pipeline-visual-judgments';
import { NATIVE_CONVERSATION_LIMITS } from '@farmslot/protocol/rpc';

import {
  assertNativeProfileCurrent,
  nativeProfileEnvironment,
  requireNativeProfile,
} from './account-profiles.js';
import { AcpRpcError } from './acp-rpc.js';
import {
  type NativeAttachmentChunkPayload,
  NativeAttachmentStore,
  toPublicAttachmentRefs,
  validateNativeAttachmentChunk,
} from './attachments.js';
import {
  ACP_AUTH_REQUIRED_CODE,
  detectNativeAuthFailureDetail,
  formatTerminalDiagnostics,
  NativeRunnerAuthError,
  RUNNER_AUTH_REQUIRED_CODE,
} from './auth-error.js';
import { NATIVE_CHECKPOINT_WAIT_MS, NativeCheckpoints, withinMs } from './checkpoint.js';
import { NativeConversationJournal, splitNativeText } from './conversation.js';
import { NATIVE_HOST_VERSION_SKEW } from './host-unavailable.js';
import { effectiveModelQuestions } from './model-questions.js';
import { NativeRequestRefused } from './process.js';
import { journalProcesses, type ProcessIdentity } from './process-tree.js';
import { nativeRunnerDefinitions as adapters } from './registry.js';
import { hostReviewSandboxAvailable, reviewProcessSandbox } from './review-sandbox.js';
import {
  alive,
  durableWrite,
  matchesProcess,
  privateDirectory,
  processGroupId,
  processIdentityAlive,
  type ProcessMetadataCache,
  readJournal,
  readJson,
  recordedProcessGroupAlive,
} from './storage.js';
import type { NativeAdapterAttachment, NativeAdapterSession, NativeEventInput } from './types.js';
import { NativeWorkerHistory } from './worker-history.js';
import {
  type NativeWorkerCancelResult,
  nativeWorkerEnvironment,
  type NativeWorkerLaunch,
  nativeWorkerLaunchDigest,
  nativeWorkerLaunchMatchesDigest,
  nativeWorkerProjectToolsFirst,
  type NativeWorkerResumeParams,
  validateNativeWorkerFilesystemPolicy,
} from './worker-launch.js';

const exec = promisify(execFile);

const MAX_TOOL_DIFFS_BYTES = 128 * 1024;
const MAX_DIAGNOSTIC_EVENT_BYTES = NATIVE_CONVERSATION_LIMITS.projectionBytes;

function compactDiagnostic(value: string): string;
function compactDiagnostic(value: unknown): unknown;
function compactDiagnostic(value: unknown): unknown {
  const json = JSON.stringify(value);
  const bytes = json === undefined ? 0 : Buffer.byteLength(json);
  return bytes > 64 * 1024 ? `[native event payload omitted: ${bytes} bytes]` : value;
}

function compactToolDiffs(
  diffs: NativeToolDiff[] | undefined,
  maxBytes = MAX_TOOL_DIFFS_BYTES,
): { diffs?: NativeToolDiff[]; notice?: string } {
  if (!diffs?.length) return { diffs };
  const totalBytes = Buffer.byteLength(JSON.stringify(diffs));
  if (totalBytes <= maxBytes) return { diffs };
  const kept: NativeToolDiff[] = [];
  let keptBytes = 2; // []
  let omittedBytes = 0;
  for (const diff of diffs) {
    const entryBytes = Buffer.byteLength(JSON.stringify(diff)) + (kept.length ? 1 : 0);
    if (keptBytes + entryBytes <= maxBytes) {
      kept.push(diff);
      keptBytes += entryBytes;
    } else {
      omittedBytes += entryBytes;
    }
  }
  const notice = `[native tool diffs omitted: ${omittedBytes || totalBytes} bytes]`;
  return { ...(kept.length ? { diffs: kept } : {}), notice };
}

/** Bound observations without changing command acceptance or authoritative results. */
export function compactEventDiagnostics(event: NativeEventInput): NativeEventInput {
  let bounded = event;
  if (bounded.tool?.diffs?.length) {
    const compacted = compactToolDiffs(bounded.tool.diffs);
    if (compacted.notice) {
      const { diffs: _oldDiffs, ...restTool } = bounded.tool;
      const existingOutput = restTool.output;
      const nextOutput =
        existingOutput === undefined
          ? compacted.notice
          : typeof existingOutput === 'string' && !existingOutput.includes(compacted.notice)
            ? `${existingOutput}\n${compacted.notice}`
            : existingOutput;
      bounded = {
        ...bounded,
        tool: {
          ...restTool,
          ...(compacted.diffs ? { diffs: compacted.diffs } : {}),
          ...(nextOutput !== undefined ? { output: nextOutput } : {}),
        },
        data: { ...bounded.data, diffsOmitted: compacted.notice },
      };
    }
  }
  if (Buffer.byteLength(JSON.stringify(bounded)) <= MAX_DIAGNOSTIC_EVENT_BYTES) return bounded;
  let diffsResult: { diffs?: NativeToolDiff[]; notice?: string } | undefined;
  if (bounded.tool?.diffs?.length) {
    diffsResult = compactToolDiffs(bounded.tool.diffs, 64 * 1024);
  }
  const notice = diffsResult?.notice;
  const compactedOutput = bounded.tool ? compactDiagnostic(bounded.tool.output) : undefined;
  const finalOutput =
    notice && compactedOutput === undefined
      ? notice
      : notice && typeof compactedOutput === 'string' && !compactedOutput.includes(notice)
        ? `${compactedOutput}\n${notice}`
        : compactedOutput;
  const compactedData = bounded.data
    ? Object.fromEntries(
        Object.entries(bounded.data).map(([key, value]) => [key, compactDiagnostic(value)]),
      )
    : undefined;
  return {
    ...bounded,
    ...(bounded.text && !bounded.type.startsWith('command.')
      ? { text: compactDiagnostic(bounded.text) }
      : {}),
    ...(bounded.chunk ? { chunk: compactDiagnostic(bounded.chunk) } : {}),
    ...(bounded.tool
      ? {
          tool: {
            ...bounded.tool,
            input: compactDiagnostic(bounded.tool.input),
            output: finalOutput,
            ...(diffsResult
              ? diffsResult.diffs
                ? { diffs: diffsResult.diffs }
                : { diffs: undefined }
              : {}),
          },
        }
      : {}),
    ...(compactedData || notice
      ? {
          data: {
            ...compactedData,
            ...(notice ? { diffsOmitted: notice } : {}),
          },
        }
      : {}),
  };
}

export async function resolveNativeExecutable(
  binary: string,
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ executable: string; version: string }> {
  let executable: string | undefined;
  const requested = binary.startsWith('~/')
    ? join(environment.HOME ?? homedir(), binary.slice(2))
    : binary;
  const candidates = isAbsolute(requested)
    ? [requested]
    : requested.includes('/')
      ? [resolve(cwd, requested)]
      : (environment.PATH ?? '')
          .split(delimiter)
          .map((directory) => resolve(cwd, directory, requested));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
    } catch (error) {
      if (['ENOENT', 'EACCES', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
        continue;
      throw error;
    }
    if (candidate.includes('/.asdf/shims/')) {
      try {
        const resolved = await exec('asdf', ['which', basename(binary)], {
          cwd,
          timeout: 10_000,
          env: environment,
        });
        executable = resolved.stdout.trim();
      } catch (error) {
        // Fresh worktrees may not select the shim's runtime. For a PATH lookup,
        // continue to another installed executable; explicit paths remain exact.
        if (
          (error as { code?: unknown }).code === 1 &&
          !isAbsolute(requested) &&
          !requested.includes('/')
        )
          continue;
        throw error;
      }
    } else executable = candidate;
    break;
  }
  if (!executable) throw new Error(`Install and log into the native ${binary} runner first`);
  executable = await realpath(executable);
  const result = await exec(executable, ['--version'], {
    cwd,
    timeout: 10_000,
    env: nativeEnvironment(executable, environment),
  });
  const version = result.stdout.trim();
  if (!version) throw new Error('Native executable did not provide version metadata');
  return { executable, version };
}

function executionContext(
  workerLaunch?: NativeWorkerLaunch,
  runner?: string,
  profile?: NativeProfileInfo,
): Record<string, string> {
  const environment = profile
    ? nativeProfileEnvironment(
        profile,
        workerLaunch ? nativeWorkerEnvironment(workerLaunch) : process.env,
      )
    : process.env;
  return {
    home: profile ? (environment.HOME ?? homedir()) : homedir(),
    codexHome: environment.CODEX_HOME ?? '',
    claudeConfigDir: environment.CLAUDE_CONFIG_DIR ?? '',
    ...(runner === 'cursor'
      ? {
          cursorConfigDir: environment.CURSOR_CONFIG_DIR ?? '',
          cursorDataDir: environment.CURSOR_DATA_DIR ?? '',
          xdgConfigHome: environment.XDG_CONFIG_HOME ?? '',
        }
      : {}),
    ...(runner === 'grok' ? { grokHome: environment.GROK_HOME ?? '' } : {}),
    ...(workerLaunch ? { workerLaunchDigest: nativeWorkerLaunchDigest(workerLaunch) } : {}),
    ...(profile
      ? {
          profileId: profile.id,
          profileDirectory: profile.directory,
          profileAccountContextId: profile.accountContextId,
        }
      : {}),
  };
}
function nativeEnvironment(
  executable: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // Native configuration may reference environment credentials. Inherit it in-process only;
  // never persist or send it over IPC. Remove parent Claude invocation context.
  const env: NodeJS.ProcessEnv = {
    ...base,
    PATH: `${dirname(executable)}${delimiter}${base.PATH ?? ''}`,
  };
  delete env.CLAUDECODE;
  return env;
}
interface StoredCommand extends NativeCommandReceipt {
  text: string;
  attachments?: NativeChatAttachmentInput[];
  leaseId?: string;
}

/** Keep idempotency for the full journal and bound the receipt window returned by reads. */
class NativeCommandReceipts extends Map<string, StoredCommand> {
  private readonly recent = new Map<string, StoredCommand>();

  override set(id: string, command: StoredCommand): this {
    // Updates keep their original insertion order, even after a receipt ages out.
    if (!this.has(id) || this.recent.has(id)) {
      this.recent.set(id, command);
      if (this.recent.size > 100) {
        const oldest = this.recent.keys().next();
        if (!oldest.done) this.recent.delete(oldest.value);
      }
    }
    return super.set(id, command);
  }

  recentValues(): IterableIterator<StoredCommand> {
    return this.recent.values();
  }
}

interface JournalEntry {
  processes?: ProcessIdentity[];
  processesAdded?: ProcessIdentity[];
  info?: NativeSessionInfo;
  context?: Record<string, string>;
  commands?: StoredCommand[];
  pending?: NativeSessionEvent[];
  event?: NativeSessionEvent;
}
interface SessionRecord {
  processes?: ProcessIdentity[];
  workerHistory: NativeWorkerHistory;
  conversations: Map<string, NativeConversationJournal>;
  info: NativeSessionInfo;
  events: NativeSessionEvent[];
  adapter?: NativeAdapterSession;
  startup?: Promise<NativeAdapterSession>;
  startupAbort?: AbortController;
  /** An uncertain initial journal write cannot become a successful retry in this host. */
  reservationError?: Error;
  workerLeaseError?: Error;
  // Retain receipts for the session lifetime so old command IDs stay idempotent.
  commands: NativeCommandReceipts;
  pendingRequests: Map<string, NativeSessionEvent>;
  /** Commands steered into the running turn; they settle with it. */
  steering?: Set<string>;
  context: Record<string, string>;
  sending: boolean;
  configuring?: boolean;
  compacting?: string;
  /** A read-only checkout: no checkpoints. */
  readOnlyCheckout?: boolean;
  /** Git checkpoints around each turn, or none (no Git working tree); opened when first needed. */
  checkpoints?: Promise<NativeCheckpoints | undefined>;
  /** The running turn's checkpoint before it, or why there is none. */
  turnStart?: { commandId: string; from?: string; unavailable?: string };
  /** The last turn's checkpoint after it while it is taken; `abandon` reports it unavailable now. */
  turnEnd?: { done: Promise<void>; abandon(reason: string): void };
}

/** How long an idle-runner upgrade fence holds without the stop that should follow it. */
const IDLE_RUNNER_FENCE_MS = Number(process.env.FARMSLOT_NATIVE_IDLE_FENCE_MS) || 60_000;

/** Runs only inside the local host. Synchronous fsync orders intent before native input. */
export class NativeSessionManager {
  private sessions = new Map<string, SessionRecord>();
  private readonly attachments: NativeAttachmentStore;
  private upgradePrepared = false;
  /** Lifts the idle-runner fence; cleared when another fence replaces it, so it lifts only its own. */
  private idleRunnerFence?: ReturnType<typeof setTimeout>;
  private pendingAdmissions = 0;

  /** Atomically fence new admissions only when no live or pre-reservation work exists. */
  prepareUpgrade(): boolean {
    if (this.pendingAdmissions) return false;
    for (const record of this.sessions.values())
      if (
        !record.info.processStopped ||
        record.sending ||
        record.configuring ||
        record.compacting ||
        record.turnEnd ||
        record.pendingRequests.size
      )
        return false;
    this.upgradePrepared = true;
    // This fence holds for good: an earlier idle-runner fence must not lift it.
    clearTimeout(this.idleRunnerFence);
    this.idleRunnerFence = undefined;
    return true;
  }

  /**
   * Fence admissions and new input for a refresh that stops idle runners too: a live runner
   * whose session is idle, with nothing being sent, configured, compacted, finished or asked,
   * doesn't block it; the supervisor's cleanup stops that runner. Returns the busy sessions
   * and fences only when there are none.
   */
  prepareIdleRunnerUpgrade(): string[] {
    // Already fenced for good (every runner stopped): nothing to add, and no timer may lift it.
    if (this.upgradePrepared && !this.idleRunnerFence) return [];
    const busy: string[] = [];
    if (this.pendingAdmissions) busy.push(`${this.pendingAdmissions} launch(es) starting`);
    for (const record of this.sessions.values()) {
      if (record.info.processStopped) continue;
      const reason =
        record.info.state !== 'idle'
          ? record.info.state
          : record.sending
            ? 'sending'
            : record.configuring
              ? 'configuring'
              : record.compacting
                ? 'compacting'
                : record.turnEnd
                  ? 'finishing a turn'
                  : record.pendingRequests.size
                    ? 'waiting on a request'
                    : record.info.approvalModePending
                      ? 'approval mode change pending'
                      : undefined;
      if (reason) busy.push(`${record.info.id} (${reason})`);
    }
    if (!busy.length) {
      this.upgradePrepared = true;
      // The supervisor's stop follows at once. If it never comes (the stop failed, or the
      // service that fenced died), the fence lifts so the idle sessions take input again.
      clearTimeout(this.idleRunnerFence);
      this.idleRunnerFence = setTimeout(() => {
        this.idleRunnerFence = undefined;
        this.upgradePrepared = false;
      }, IDLE_RUNNER_FENCE_MS);
      this.idleRunnerFence.unref();
    }
    return busy;
  }

  private assertAdmissionOpen(): void {
    if (this.upgradePrepared)
      throw Object.assign(
        new Error(
          'Native host is fenced for a runtime upgrade; new launches and input are blocked while it refreshes',
        ),
        { code: NATIVE_HOST_VERSION_SKEW },
      );
  }

  private async admit<T>(operation: () => Promise<T>): Promise<T> {
    this.assertAdmissionOpen();
    this.pendingAdmissions += 1;
    try {
      return await operation();
    } finally {
      this.pendingAdmissions -= 1;
    }
  }

  private readonly conversationGeneration = randomUUID();
  private readonly processObservations: ProcessMetadataCache = new Map();
  /** Responses being delivered, by request ID. A resolution outside delivery has no known decision. */
  private readonly delivering = new Map<string, NativeSessionResponse>();
  private persisted = new WeakMap<
    SessionRecord,
    {
      info?: string;
      context?: string;
      pending?: string;
      processes?: ProcessIdentity[];
      commands: Map<string, string>;
    }
  >();

  constructor(
    private readonly root: string,
    private readonly executionNodeId = 'local',
  ) {
    privateDirectory(root);
    this.attachments = new NativeAttachmentStore(root);
    for (const name of readdirSync(root).filter((name) => name.endsWith('.journal'))) {
      const path = join(root, name);
      // A settled session's summary stands in for its journal until something reads it.
      const dormant = this.dormantRecord(path);
      if (dormant) {
        this.sessions.set(dormant.info.id, dormant);
        continue;
      }
      const record = this.replayJournal(path);
      // The first durable record precedes process launch; a torn first write owned no input.
      if (!record) continue;
      this.sessions.set(record.info.id, record);
      if (!['closed', 'failed'].includes(record.info.state)) {
        record.info.state = 'failed';
        record.info.recovery =
          'Native host stopped. Verify the old process group is stopped, then explicitly resume the saved native identity.';
        for (const command of record.commands.values())
          if (command.state === 'pending' && !command.queued) command.state = 'unknown';
        this.append(record, {
          type: 'session.closed',
          status: 'failed',
          text: record.info.recovery,
        });
      } else this.writeSummary(record, path);
    }
    // A summary whose journal is gone (archived, or removed by hand) is not kept.
    const summaries = join(this.root, 'summaries');
    if (existsSync(summaries))
      for (const name of readdirSync(summaries))
        if (
          name.endsWith('.json') &&
          !existsSync(join(this.root, `${basename(name, '.json')}.journal`))
        )
          rmSync(join(summaries, name), { force: true });
    // Sweep orphaned or stale staged attachments from crashed/closed sessions on startup.
    const activeAttachmentSessions = new Set<string>();
    for (const [id, record] of this.sessions) {
      if (!['closed', 'failed'].includes(record.info.state)) activeAttachmentSessions.add(id);
    }
    this.attachments.sweepStaleSessions(activeAttachmentSessions);
    durableWrite(join(this.root, 'metadata.json'), { revision: randomUUID() });
  }
  /** Records whose journal run retention archived; nothing writes their journal again. */
  private readonly archived = new WeakSet<SessionRecord>();
  /** Journals of settled sessions not yet replayed in this host, by record. */
  private readonly dormant = new WeakMap<SessionRecord, string>();
  private archiveDirectory(): string {
    return join(dirname(this.root), 'archive');
  }
  private summaryPath(journal: string): string {
    return join(this.root, 'summaries', `${basename(journal, '.journal')}.json`);
  }
  /**
   * A settled session (closed or failed, its process confirmed stopped, nothing pending) needs
   * only its identity until something reads it, so host startup records that summary instead of
   * replaying the whole journal on every start.
   */
  private writeSummary(record: SessionRecord, journal: string): void {
    if (
      !['closed', 'failed'].includes(record.info.state) ||
      record.info.processStopped !== true ||
      record.pendingRequests.size
    )
      return;
    privateDirectory(join(this.root, 'summaries'));
    durableWrite(this.summaryPath(journal), {
      version: 1,
      journalBytes: statSync(journal).size,
      info: record.info,
      context: record.context,
    });
  }
  /** The summary record of a settled session whose journal is unchanged since it was written. */
  private dormantRecord(journal: string): SessionRecord | undefined {
    const file = this.summaryPath(journal);
    if (!existsSync(file)) return undefined;
    let summary: {
      version?: number;
      journalBytes?: number;
      info?: NativeSessionInfo;
      context?: Record<string, string>;
    };
    try {
      summary = readJson(file);
    } catch (error) {
      // An unreadable or torn summary only costs a full replay of its journal, which is the
      // authority; anything else (a foreign or unsafe file) still stops the host.
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
        return undefined;
      throw error;
    }
    const { info, context } = summary;
    if (
      summary.version !== 1 ||
      summary.journalBytes !== statSync(journal).size ||
      !info ||
      !context ||
      info.id !== basename(journal, '.journal') ||
      !['closed', 'failed'].includes(info.state) ||
      info.processStopped !== true
    )
      return undefined;
    if (info.executionNodeId !== this.executionNodeId)
      throw new Error('Native journal belongs to another execution node');
    const record: SessionRecord = {
      workerHistory: new NativeWorkerHistory(),
      conversations: new Map(),
      info,
      context,
      commands: new NativeCommandReceipts(),
      events: [],
      pendingRequests: new Map(),
      sending: false,
    };
    this.dormant.set(record, journal);
    return record;
  }
  /** Replay a dormant session's journal into its record, the first time anything reads it. */
  private hydrate(record: SessionRecord): SessionRecord {
    const journal = this.dormant.get(record);
    if (!journal) return record;
    const replayed = this.replayJournal(journal);
    if (!replayed || replayed.info.id !== record.info.id)
      throw new Error('Native session journal changed since its summary');
    this.dormant.delete(record);
    Object.assign(record, replayed);
    this.persisted.set(record, this.persisted.get(replayed)!);
    return record;
  }
  /** Replay one journal into a record, recording what was persisted; undefined for an empty one. */
  private replayJournal(path: string): SessionRecord | undefined {
    const entries = readJournal(path).map((line) => JSON.parse(line) as JournalEntry);
    if (!entries.length) return undefined;
    let info: NativeSessionInfo | undefined;
    let context: Record<string, string> | undefined;
    const processes = journalProcesses(entries);
    let pending: NativeSessionEvent[] = [];
    const commands = new NativeCommandReceipts();
    const events: NativeSessionEvent[] = [];
    const workerHistory = new NativeWorkerHistory();
    const conversations = new Map<string, NativeConversationJournal>();
    for (const entry of entries) {
      workerHistory.observe(entry);
      info = entry.info ?? info;
      context = entry.context ?? context;
      pending = entry.pending ?? pending;
      for (const command of entry.commands ?? []) commands.set(command.commandId, command);
      if (entry.event) events.push(entry.event);
      if (info)
        this.updateConversation(
          {
            info,
            events,
            commands,
            pendingRequests: new Map(pending.map((event) => [event.request!.id, event])),
            workerHistory,
            conversations,
          },
          entry.event,
          Boolean(entry.info || entry.commands || entry.pending),
        );
    }
    if (!info || !context) throw new Error('Native journal has no durable session identity');
    if (info.executionNodeId !== this.executionNodeId)
      throw new Error('Native journal belongs to another execution node');
    const record: SessionRecord = {
      workerHistory,
      conversations,
      info,
      context,
      processes,
      commands,
      events,
      pendingRequests: new Map(pending.map((event) => [event.request!.id, event])),
      sending: false,
    };
    this.persisted.set(record, {
      info: JSON.stringify(info),
      context: JSON.stringify(context),
      processes,
      pending: JSON.stringify(pending),
      commands: new Map([...commands].map(([id, command]) => [id, JSON.stringify(command)])),
    });
    return record;
  }
  private persist(record: SessionRecord, event?: NativeSessionEvent): void {
    // A late event from an archived session's stopped adapter must not recreate its journal.
    if (this.archived.has(record)) return;
    const previous = this.persisted.get(record) ?? { commands: new Map<string, string>() };
    const info = JSON.stringify(record.info);
    const context = JSON.stringify(record.context);
    const pending = JSON.stringify([...record.pendingRequests.values()]);
    const processes = record.processes;
    const commands = [...record.commands.values()].filter(
      (command) => previous.commands.get(command.commandId) !== JSON.stringify(command),
    );
    const entry: JournalEntry = {
      ...(processes !== previous.processes && processes
        ? { processesAdded: processes.slice(previous.processes?.length ?? 0) }
        : {}),
      ...(info !== previous.info ? { info: record.info } : {}),
      ...(context !== previous.context ? { context: record.context } : {}),
      ...(pending !== previous.pending ? { pending: [...record.pendingRequests.values()] } : {}),
      ...(commands.length ? { commands } : {}),
      event,
    };
    if (
      !event &&
      !entry.info &&
      !entry.context &&
      !entry.pending &&
      !entry.commands &&
      !entry.processesAdded
    )
      return;
    const fd = openSync(join(this.root, `${record.info.id}.journal`), 'a', 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(entry)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const directory = openSync(this.root, 'r');
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
    for (const command of commands)
      previous.commands.set(command.commandId, JSON.stringify(command));
    this.persisted.set(record, { info, context, pending, processes, commands: previous.commands });
    record.workerHistory.observe(entry);
    if (entry.info || entry.commands || entry.pending)
      durableWrite(join(this.root, 'metadata.json'), { revision: randomUUID() });
    this.updateConversation(record, event, Boolean(entry.info || entry.commands || entry.pending));
  }
  create(
    owner: string,
    params: NativeSessionCreateParams,
    workerLaunch?: NativeWorkerLaunch,
    requester?: NativeSessionRequester,
    trustedExecutable?: string,
  ): Promise<NativeSessionInfo> {
    return this.admit(() =>
      this.start(
        owner,
        params,
        undefined,
        workerLaunch,
        undefined,
        undefined,
        requester,
        trustedExecutable,
      ),
    );
  }

  async ensure(
    owner: string,
    params: NativeSessionEnsureParams,
    workerLaunch?: NativeWorkerLaunch,
    requester?: NativeSessionRequester,
    trustedExecutable?: string,
    sessionEnvironmentOverrides?: Readonly<Record<string, string>>,
  ): Promise<NativeSessionInfo> {
    if (
      typeof params.sessionId !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(params.sessionId)
    )
      throw new Error('Reserved sessionId must be a lowercase UUID');
    if ('resumeSessionId' in params && params.resumeSessionId !== undefined)
      throw new Error('Reserved sessionId is for initial creation, not resume');
    return this.admit(() =>
      this.start(
        owner,
        params,
        params.sessionId,
        workerLaunch,
        undefined,
        undefined,
        requester,
        trustedExecutable,
        sessionEnvironmentOverrides,
      ),
    );
  }

  resumeWorker(
    owner: string,
    params: NativeWorkerResumeParams,
    launch: NativeWorkerLaunch,
  ): Promise<NativeSessionInfo> {
    const assertCurrent = () => {
      this.assertWorkerLease(owner, params.sessionId, params.generation, launch.leaseId, true);
      const record = this.owned(owner, params.sessionId);
      if (record.info.nativeSessionId !== params.resumeSessionId)
        throw new Error('Worker recovery must preserve its recorded session identity');
      if (
        existsSync(this.resumeCancellationPath(params.sessionId, launch.leaseId, params.commandId))
      )
        throw new Error('Native worker recovery operation was cancelled before launch');
    };
    return this.admit(() =>
      this.start(owner, params, undefined, launch, assertCurrent, params.relocation),
    );
  }

  private async start(
    ownerPrincipalId: string,
    params: NativeSessionCreateParams,
    reservedId?: string,
    workerLaunch?: NativeWorkerLaunch,
    assertResumeCurrent?: () => void,
    relocation?: NativeWorkerResumeParams['relocation'],
    requester?: NativeSessionRequester,
    trustedExecutable?: string,
    sessionEnvironmentOverrides?: Readonly<Record<string, string>>,
  ): Promise<NativeSessionInfo> {
    assertResumeCurrent?.();
    if (workerLaunch && params.approvalMode !== undefined)
      throw new Error('Workers retain their launch approval policy');
    let requestedName: string | undefined;
    if (params.name !== undefined) {
      if (workerLaunch)
        throw Object.assign(new Error('Worker sessions do not accept custom names'), {
          code: 'INVALID_PARAMS',
        });
      const parsedName = normalizeNativeSessionName(params.name);
      if (!parsedName.ok)
        throw Object.assign(new Error(parsedName.error), { code: 'INVALID_PARAMS' });
      requestedName = parsedName.name;
    }
    const profile = params.profileId
      ? requireNativeProfile(params.profileId, params.runner)
      : undefined;
    if (profile && params.accountContextId !== profile.accountContextId)
      throw new Error('Native account profile changed; select its current account binding');
    if (params.executionNodeId !== undefined && params.executionNodeId !== this.executionNodeId)
      throw new Error('Native session targets another execution node');
    if (reservedId !== undefined) {
      const existing = this.existingCreation(ownerPrincipalId, params, reservedId, workerLaunch);
      if (existing) return this.createdSession(existing);
      if (workerLaunch) this.assertWorkerNotCancelled(reservedId);
    }
    const transport = adapters[params.runner];
    if (!transport) throw new Error(`Runner has no native transport: ${params.runner}`);
    if (
      params.resultSchema &&
      !transport.adapter.capabilities.structuredResultSchemas?.includes(params.resultSchema)
    )
      throw new Error('Native runner does not support the requested structured result schema');
    if (workerLaunch && !transport.supportsWorkers)
      throw new Error('Native worker execution is not supported for this runner');
    if (workerLaunch?.filesystemPolicy && !transport.supportsReadOnlyWorkspace)
      throw new Error('Native runner cannot enforce a read-only source workspace');
    if (!isAbsolute(params.cwd) || !(await stat(params.cwd)).isDirectory())
      throw new Error('Native cwd must be an existing absolute directory');
    let previous: SessionRecord | undefined;
    let mode = params.mode ?? 'default';
    if (params.resumeSessionId) {
      previous = [...this.sessions.values()]
        .reverse()
        .find(
          (record) =>
            record.info.nativeSessionId === params.resumeSessionId &&
            record.info.runner === params.runner,
        );
      if (!previous || previous.info.ownerPrincipalId !== ownerPrincipalId)
        throw new Error('Resume requires an owned native session');
      // A resume continues the saved history, so a dormant session is replayed first.
      this.hydrate(previous);
      if (previous.info.workerManaged && !workerLaunch)
        throw new Error('Worker recovery requires pinned worker controls');
      this.reconcileMissingProcess(previous);
      const unavailable = transport.adapter.resumeUnavailableReason?.(previous.info.version);
      if (unavailable) throw new Error(unavailable);
      if (!['closed', 'failed'].includes(previous.info.state))
        throw new Error('Close the current native input owner before resuming');
      if (previous.info.processPid && !previous.info.processStopped)
        throw new Error('Native process cleanup is unconfirmed; recovery is blocked');
      if (previous.context.workerLaunchDigest && !workerLaunch)
        throw new Error('Worker recovery requires its recorded launch configuration');
      if (previous.info.workerLeaseId !== workerLaunch?.leaseId)
        throw new Error('Worker recovery must preserve its task lease');
      const currentContext = executionContext(workerLaunch, params.runner, profile);
      if (
        workerLaunch?.reviewerEnvironmentKeys &&
        (!previous.context.workerLaunchDigest ||
          !nativeWorkerLaunchMatchesDigest(previous.context.workerLaunchDigest, workerLaunch))
      )
        throw new Error('Worker recovery must preserve its reviewer launch identity');
      const previousContext = workerLaunch?.reviewerEnvironmentKeys
        ? { ...previous.context, workerLaunchDigest: currentContext.workerLaunchDigest }
        : previous.context;
      const ambientHome =
        (workerLaunch ? nativeWorkerEnvironment(workerLaunch) : process.env).HOME ?? homedir();
      if (
        JSON.stringify(previousContext) !== JSON.stringify(currentContext) &&
        !transport.canResumeExecutionContext?.(previousContext, currentContext, ambientHome)
      )
        throw new Error('Resume must preserve the native account execution context');
      if (relocation) {
        if (
          !assertResumeCurrent ||
          relocation.fromCwd !== previous.info.cwd ||
          !previous.info.capabilities.resumeAcrossWorkspaces
        )
          throw new Error(
            'Native relocation requires the exact previous workspace and a portable saved session',
          );
        const roots = await Promise.all(
          [previous.info.cwd, params.cwd].map(async (cwd) => {
            const result = await exec(
              'git',
              ['rev-parse', '--path-format=absolute', '--git-common-dir'],
              { cwd, timeout: 10_000 },
            );
            return realpath(result.stdout.trim());
          }),
        );
        if (roots[0] !== roots[1])
          throw new Error('Native relocation requires sibling worktrees of the same repository');
        const unavailable = transport.adapter.workspaceResumeUnavailableReason?.(
          previous.info.version,
        );
        if (unavailable) throw new Error(unavailable);
      } else if (previous.info.cwd !== params.cwd)
        throw new Error('Resume must preserve the recorded working directory');
      mode = params.mode ?? previous.info.mode;
    }
    if (!transport.adapter.capabilities.modes.includes(mode))
      throw new Error('Native runner does not support this interaction mode');
    let baseEnvironment: NodeJS.ProcessEnv;
    if (workerLaunch) {
      baseEnvironment = nativeWorkerEnvironment(workerLaunch);
    } else if (sessionEnvironmentOverrides) {
      baseEnvironment = { ...process.env, ...sessionEnvironmentOverrides };
      if (sessionEnvironmentOverrides.FARMSLOT_URL) delete baseEnvironment.GW_URL;
    } else {
      baseEnvironment = process.env;
    }
    const environment = profile
      ? nativeProfileEnvironment(profile, baseEnvironment)
      : baseEnvironment;
    const resolved = await resolveNativeExecutable(
      workerLaunch?.executable ?? trustedExecutable ?? transport.binary,
      params.cwd,
      environment,
    );
    if (
      previous &&
      workerLaunch?.reviewerEnvironmentKeys &&
      (previous.info.executable !== resolved.executable ||
        previous.info.version !== resolved.version)
    )
      throw new Error('Reviewer recovery must preserve the resolved runner binary');
    const unavailable = transport.adapter.resumeUnavailableReason?.(resolved.version);
    if (params.resumeSessionId && unavailable) throw new Error(unavailable);
    let filesystemPolicy = workerLaunch?.filesystemPolicy;
    if (filesystemPolicy) {
      const unsupported = transport.adapter.filesystemPolicyUnavailableReason?.(resolved.version);
      if (
        unsupported ||
        (!transport.adapter.filesystemPolicyUnavailableReason && !hostReviewSandboxAvailable())
      )
        throw new Error(unsupported ?? 'Native runner cannot enforce filesystem policy');
      filesystemPolicy = validateNativeWorkerFilesystemPolicy({
        readOnlyRoots: await Promise.all(
          [...filesystemPolicy.readOnlyRoots, this.root].map((root) => realpath(root)),
        ),
        writableRoots: await Promise.all(
          filesystemPolicy.writableRoots.map((root) => realpath(root)),
        ),
      });
      if (!filesystemPolicy.readOnlyRoots.includes(await realpath(params.cwd)))
        throw new Error('Native worker cwd must be an explicit read-only source root');
      if (
        !transport.adapter.filesystemPolicyUnavailableReason &&
        existsSync(join(params.cwd, '.git'))
      ) {
        const gitDirectory = await exec(
          'git',
          ['rev-parse', '--path-format=absolute', '--git-common-dir'],
          { cwd: params.cwd, timeout: 10000 },
        );
        filesystemPolicy.readOnlyRoots.push(await realpath(gitDirectory.stdout.trim()));
      }
      if (workerLaunch?.safetyTier !== 'sandboxed')
        throw new Error('Read-only native workers require sandboxed execution');
    }
    const hostProtection =
      filesystemPolicy && !transport.adapter.filesystemPolicyUnavailableReason
        ? await reviewProcessSandbox(
            filesystemPolicy,
            transport.reviewRuntimeRoots?.(environment) ?? [],
            transport.reviewConfigurationRoots?.(params.cwd) ?? [],
            transport.reviewRuntimeAccess?.(environment),
          )
        : undefined;
    if (relocation) {
      const unavailable = transport.adapter.workspaceResumeUnavailableReason?.(resolved.version);
      if (unavailable) throw new Error(unavailable);
    }
    // A private worker source policy identifies a farm-created review workspace.
    // Ordinary native conversations never write trust into the operator's configuration.
    const sessionEnvironment = nativeEnvironment(resolved.executable, {
      ...environment,
      ...(hostProtection
        ? {
            TMPDIR: hostProtection.temporaryDirectory,
            ...Object.fromEntries(
              (transport.reviewTemporaryDirectoryVariables ?? []).map((name) => [
                name,
                hostProtection.temporaryDirectory,
              ]),
            ),
          }
        : {}),
    });
    // A worker resolves Node like its launch probe: project-pinned tools ahead of the runner's own
    // directory, which may hold the Node the runner was installed with (F318).
    const runnerEnvironment = workerLaunch
      ? nativeWorkerProjectToolsFirst(sessionEnvironment)
      : sessionEnvironment;
    if (filesystemPolicy)
      transport.trustWorkspace?.(params.cwd, runnerEnvironment, ownerPrincipalId, {
        executable: resolved.executable,
        processSandbox: hostProtection?.sandbox,
        inspectionCwd: hostProtection?.temporaryDirectory,
      });
    // Validation above awaits filesystem/process probes. Recheck synchronously before reservation.
    assertResumeCurrent?.();
    if (profile) assertNativeProfileCurrent(profile);
    const existing = this.existingCreation(ownerPrincipalId, params, reservedId, workerLaunch);
    if (existing) return this.createdSession(existing);
    if (reservedId && workerLaunch) this.assertWorkerNotCancelled(reservedId);
    // Reserve before starting the child, so simultaneous resume calls cannot create two input owners.
    if (
      params.resumeSessionId &&
      [...this.sessions.values()].some(
        (record) =>
          record.info.nativeSessionId === params.resumeSessionId &&
          !['closed', 'failed'].includes(record.info.state),
      )
    )
      throw new Error('Native session already has an input owner');
    const effort = workerLaunch
      ? workerLaunch.effort
      : (params.effort ?? previous?.info.effort ?? transport.defaultEffort);
    if (requestedName !== undefined) {
      this.assertUniqueActiveName(ownerPrincipalId, requestedName, previous?.info.id);
    }
    const inheritedName =
      !workerLaunch &&
      requestedName === undefined &&
      previous?.info.name &&
      !this.findActiveSessionByName(ownerPrincipalId, previous.info.name, previous.info.id)
        ? previous.info.name
        : undefined;
    const sessionName = requestedName ?? inheritedName;
    const info: NativeSessionInfo = {
      ...(previous?.info.contextCompactions &&
      previous.info.nativeSessionId === params.resumeSessionId
        ? { contextCompactions: structuredClone(previous.info.contextCompactions) }
        : {}),
      id: previous?.info.id ?? reservedId ?? randomUUID(),
      ...(sessionName ? { name: sessionName } : {}),
      generation: randomUUID(),
      hostPid: process.pid,
      runner: params.runner,
      nativeSessionId: params.resumeSessionId ?? '',
      ...(previous
        ? { nativeSessionHasInput: previous.info.nativeSessionHasInput }
        : params.runner === 'codex'
          ? { nativeSessionHasInput: false }
          : {}),
      ownerPrincipalId,
      ...(previous
        ? {
            requestedByPrincipalId: previous.info.requestedByPrincipalId,
            requestedByPrincipalGeneration: previous.info.requestedByPrincipalGeneration,
          }
        : requester
          ? {
              requestedByPrincipalId: requester.principalId,
              requestedByPrincipalGeneration: requester.principalGeneration,
            }
          : {}),
      executionNodeId: this.executionNodeId,
      accountContextId:
        profile?.accountContextId ??
        (this.executionNodeId === 'local'
          ? `native-local:${ownerPrincipalId}`
          : `native-node:${JSON.stringify([this.executionNodeId, ownerPrincipalId])}`),
      ...(profile ? { profileId: profile.id } : {}),
      cwd: params.cwd,
      ...resolved,
      model: params.model ?? previous?.info.model,
      mode,
      ...(!workerLaunch
        ? { approvalMode: params.approvalMode ?? previous?.info.approvalMode ?? 'ask' }
        : {}),
      accountMode: 'native',
      resultSchema: params.resultSchema ?? previous?.info.resultSchema,
      ...(effort ? { effort } : {}),
      ...(workerLaunch
        ? {
            workerManaged: true,
            workerLeaseId: workerLaunch.leaseId,
            workerModelQuestions: effectiveModelQuestions(workerLaunch.modelQuestions),
          }
        : {}),
      state: 'starting',
      capabilities: {
        ...transport.adapter.capabilities,
        resumeAcrossWorkspaces:
          transport.adapter.capabilities.resumeAcrossWorkspaces === true &&
          // A source policy pins exact paths in the launch digest. Relocation must
          // not silently rewrite its grants while resuming the saved conversation.
          !workerLaunch?.filesystemPolicy &&
          !transport.adapter.workspaceResumeUnavailableReason?.(resolved.version),
      },
    };
    const record: SessionRecord = {
      workerHistory: previous?.workerHistory ?? new NativeWorkerHistory(),
      conversations: previous?.conversations ?? new Map(),
      info,
      events: previous?.events ?? [],
      commands: previous?.commands ?? new NativeCommandReceipts(),
      pendingRequests: new Map(),
      context: executionContext(workerLaunch, params.runner, profile),
      sending: false,
    };
    this.sessions.set(info.id, record);
    for (const command of record.commands.values()) {
      if (!command.queued) continue;
      if (command.leaseId !== info.workerLeaseId) {
        command.queued = false;
        command.state = 'failed';
      } else command.generation = info.generation;
    }
    if (previous) {
      const saved = this.persisted.get(previous);
      if (saved) this.persisted.set(record, saved);
    }
    try {
      this.persist(record);
    } catch (error) {
      record.reservationError = error as Error;
      info.state = 'failed';
      info.recovery = 'Initial session reservation could not be persisted; no runner was launched.';
      throw error;
    }
    try {
      // A read-only checkout is never written, so its turns change nothing to checkpoint.
      record.readOnlyCheckout = !!filesystemPolicy;
      record.startupAbort = new AbortController();
      record.startup = transport.adapter.start(
        {
          ...params,
          resultSchema: info.resultSchema,
          signal: record.startupAbort.signal,
          mode,
          model: info.model,
          effort,
          approvalMode: info.approvalMode,
          onSpawn: (pid, identity) => {
            info.processPid = pid;
            info.processIdentity = identity;
            info.processStopped = false;
            this.persist(record);
          },
          onProcessSnapshot: (snapshot) => {
            const known = new Map(
              (record.processes ?? []).map((process) => [
                `${process.pid}:${process.identity}`,
                process,
              ]),
            );
            const count = known.size;
            for (const process of snapshot)
              known.set(`${process.pid}:${process.identity}`, process);
            if (record.processes === undefined || known.size !== count) {
              record.processes = [...known.values()];
              this.persist(record);
            }
          },
          executable: resolved.executable,
          env: runnerEnvironment,
          processSandbox: hostProtection?.sandbox,
          ...(workerLaunch
            ? {
                effort: workerLaunch.effort,
                safetyTier: workerLaunch.safetyTier,
                approvalPolicy: workerLaunch.approvalPolicy,
                modelQuestions: workerLaunch.modelQuestions,
                harnessProfileId: workerLaunch.harnessProfileId,
                filesystemPolicy,
              }
            : {}),
        },
        (event) => this.append(record, event),
      );
      record.adapter = await record.startup;
      info.nativeSessionId = record.adapter.nativeSessionId;
      // Preserve info.model as the original requested configuration so idempotent retries match.
      if (record.adapter.model) info.observedModel = record.adapter.model;
      if (record.adapter.capabilities)
        info.capabilities = {
          ...record.adapter.capabilities,
          resumeAcrossWorkspaces: info.capabilities.resumeAcrossWorkspaces,
        };
      if (info.state === 'starting') info.state = 'idle';
      delete info.error;
      delete info.errorCode;
      delete info.errorUserAction;
      this.persist(record);
      this.scheduleQueuedInput(record);
      return this.snapshot(record);
    } catch (error) {
      const errorStdoutLines =
        error &&
        typeof error === 'object' &&
        'stdoutLines' in error &&
        Array.isArray((error as { stdoutLines?: unknown }).stdoutLines)
          ? ((error as { stdoutLines: unknown[] }).stdoutLines.filter(
              (line): line is string => typeof line === 'string',
            ) as string[])
          : undefined;
      const errorStderrTail =
        error &&
        typeof error === 'object' &&
        'stderrTail' in error &&
        Array.isArray((error as { stderrTail?: unknown }).stderrTail)
          ? ((error as { stderrTail: unknown[] }).stderrTail.filter(
              (line): line is string => typeof line === 'string',
            ) as string[])
          : undefined;
      const terminalDiagnostic = formatTerminalDiagnostics(
        record.info.stderrTail?.length ? record.info.stderrTail : errorStderrTail,
        errorStdoutLines,
      );
      let authDetail = detectNativeAuthFailureDetail({ error });
      const isNonAuthAcpError =
        error instanceof AcpRpcError && error.code !== ACP_AUTH_REQUIRED_CODE;
      const hasStructuredNonAuthCode =
        error instanceof Error &&
        'code' in error &&
        typeof (error as { code?: unknown }).code === 'string' &&
        (error as { code: string }).code.length > 0 &&
        (error as { code: string }).code !== RUNNER_AUTH_REQUIRED_CODE;
      if (
        !authDetail &&
        !isNonAuthAcpError &&
        !hasStructuredNonAuthCode &&
        transport.account.observe
      ) {
        try {
          const observed = await transport.account.observe({
            cwd: params.cwd,
            executable: resolved.executable,
            env: runnerEnvironment,
          });
          if (observed.login === 'signed-out') {
            authDetail = terminalDiagnostic ?? 'CLI is not signed in';
          }
        } catch {
          // Account observation failure must never mask the original startup error.
        }
      }
      const baseError = error instanceof Error ? error : new Error(String(error));
      const finalError = authDetail
        ? new NativeRunnerAuthError({
            runner: params.runner,
            node: this.executionNodeId,
            profileId: profile?.id,
            accountLabel: workerLaunch?.accountLabel,
            login: {
              binary: transport.binary,
              loginArgs: transport.account.loginArgs,
            },
            detail: authDetail,
            cause: error,
          })
        : terminalDiagnostic &&
            !hasStructuredNonAuthCode &&
            !(baseError instanceof AcpRpcError) &&
            !baseError.message.includes(terminalDiagnostic)
          ? new Error(`${baseError.message} (${terminalDiagnostic})`, { cause: error })
          : baseError;
      info.state = 'failed';
      info.error = finalError.message;
      if (finalError instanceof NativeRunnerAuthError) {
        info.errorCode = finalError.code;
        info.errorUserAction = finalError.userAction;
      } else {
        delete info.errorCode;
        delete info.errorUserAction;
      }
      this.append(record, { type: 'error', text: finalError.message });
      throw finalError;
    }
  }

  private existingCreation(
    owner: string,
    params: NativeSessionCreateParams,
    reservedId?: string,
    workerLaunch?: NativeWorkerLaunch,
  ): SessionRecord | undefined {
    const found = reservedId ? this.sessions.get(reservedId) : undefined;
    if (!found) {
      // A reserved id whose journal run retention archived is never reused for a new session.
      if (reservedId && existsSync(join(this.archiveDirectory(), `${reservedId}.journal`)))
        throw new Error('Reserved sessionId belongs to an archived native session');
      return undefined;
    }
    const record = this.hydrate(found);
    if (record.info.ownerPrincipalId !== owner)
      throw new Error('Reserved sessionId belongs to another owner');
    if (record.info.workerLeaseId !== workerLaunch?.leaseId)
      throw new Error('Reserved sessionId belongs to another worker task lease');
    for (const field of [
      'runner',
      'cwd',
      'model',
      'mode',
      'profileId',
      'resultSchema',
      'approvalMode',
    ] as const) {
      const requested =
        field === 'mode'
          ? (params.mode ?? 'default')
          : field === 'approvalMode' && !workerLaunch
            ? (params.approvalMode ?? 'ask')
            : params[field];
      if (
        (field === 'approvalMode' && !workerLaunch
          ? (record.info[field] ?? 'ask')
          : record.info[field]) !== requested
      )
        throw new Error(`Reserved sessionId launch configuration differs: ${field}`);
    }
    if (!workerLaunch && params.effort !== undefined && record.info.effort !== params.effort)
      throw new Error('Reserved sessionId launch configuration differs: effort');
    if (
      workerLaunch
        ? !record.context.workerLaunchDigest ||
          !nativeWorkerLaunchMatchesDigest(record.context.workerLaunchDigest, workerLaunch)
        : record.context.workerLaunchDigest !== undefined
    )
      throw new Error(
        'Reserved sessionId launch configuration differs: worker launch configuration',
      );
    const profile = params.profileId
      ? requireNativeProfile(params.profileId, params.runner)
      : undefined;
    const currentContext = executionContext(workerLaunch, params.runner, profile);
    const previousContext = workerLaunch
      ? { ...record.context, workerLaunchDigest: currentContext.workerLaunchDigest }
      : record.context;
    if (JSON.stringify(previousContext) !== JSON.stringify(currentContext))
      throw new Error('Reserved sessionId launch configuration differs: account execution context');
    if (workerLaunch) this.upgradeWorkerLaunchDigest(record, workerLaunch);
    return record;
  }

  private async createdSession(record: SessionRecord): Promise<NativeSessionInfo> {
    if (record.reservationError) throw record.reservationError;
    if (record.workerLeaseError) throw record.workerLeaseError;
    if (record.info.state === 'starting' && record.startup) await record.startup;
    // Failed/closed reservations remain explicit. A retry cannot create a replacement process.
    return this.snapshot(record);
  }

  assertWorkerLease(
    owner: string,
    id: string,
    generation: string,
    leaseId: string,
    closing = false,
  ): void {
    const record = this.owned(owner, id);
    if (record.info.generation !== generation || record.info.workerLeaseId !== leaseId)
      throw new Error('Native worker generation or task lease changed');
    if (record.workerLeaseError && !closing) throw record.workerLeaseError;
  }

  /** Standalone input only: a worker's input carries its run context, generation and lease. */
  assertUnmanagedSession(owner: string, id: string): void {
    if (this.owned(owner, id, this.processObservations).info.workerManaged)
      throw new Error('Native worker input requires its run context, generation and task lease');
  }

  async closeWorker(
    owner: string,
    id: string,
    generation: string,
    leaseId: string,
  ): Promise<NativeSessionInfo> {
    this.assertWorkerLease(owner, id, generation, leaseId, true);
    const record = this.owned(owner, id);
    await this.close(owner, id);
    return this.snapshot(record);
  }

  private assertWorkerNotCancelled(id: string): void {
    if (existsSync(join(this.root, 'cancelled-workers', `${id}.json`)))
      throw new Error('Native worker reservation was cancelled before launch');
  }

  private recordedLeaderAlive(record: SessionRecord, observations?: ProcessMetadataCache): boolean {
    const pid = record.info.processPid;
    if (!pid) return false;
    const identity = record.processes?.find((process) => process.pid === pid)?.identity;
    if (identity) return processIdentityAlive(pid, identity, observations);
    if (!record.info.processIdentity) return alive(pid);
    try {
      return matchesProcess(pid, record.info.processIdentity, observations);
    } catch (error) {
      const probe = error as { status?: number; code?: string };
      // Presence with unreadable identity blocks cleanup without breaking reads.
      if (probe.status === 1 || probe.code === 'EPERM' || probe.code === 'EACCES') return true;
      throw error;
    }
  }

  private recordedGroupAlive(record: SessionRecord, observations?: ProcessMetadataCache): boolean {
    const pid = record.info.processPid;
    if (!pid) return false;
    const leader = record.processes?.find((process) => process.pid === pid);
    if (!recordedProcessGroupAlive(pid, leader?.identity, undefined, observations)) return false;
    // Positive attribution to another native generation distinguishes a reused
    // numeric group. Unknown groups still block; neither case receives a signal.
    for (const candidate of this.sessions.values()) {
      if (
        candidate === record ||
        candidate.info.generation === record.info.generation ||
        candidate.info.processPid !== pid ||
        candidate.info.processStopped ||
        !candidate.info.processIdentity
      )
        continue;
      try {
        if (!matchesProcess(pid, candidate.info.processIdentity, observations)) continue;
        const observedGroup = processGroupId(pid, observations);
        if (
          observedGroup === pid &&
          matchesProcess(pid, candidate.info.processIdentity, observations)
        )
          return false;
      } catch (error) {
        const probe = error as { status?: number; code?: string };
        if (probe.status === 1 || probe.code === 'EPERM' || probe.code === 'EACCES') continue;
        throw error;
      }
    }
    return true;
  }

  /** Explicit operator attestation covers legacy journals without descendant evidence. */
  async confirmWorkerStopped(
    owner: string,
    id: string,
    generation: string,
    leaseId: string,
  ): Promise<NativeSessionInfo> {
    this.assertWorkerLease(owner, id, generation, leaseId, true);
    const record = this.owned(owner, id);
    if (record.info.processStopped) return this.snapshot(record);
    const adapter = record.adapter;
    const absent = 'Stop confirmation requires an absent native process and process group';
    const terminal = () =>
      !!record.info.processPid && ['closed', 'failed'].includes(record.info.state);
    if (!terminal()) throw new Error(absent);
    if (adapter || record.startup) {
      // Only the process owner has the descendants discovered during termination.
      const observedExit =
        typeof record.info.exitCode === 'number' || typeof record.info.signal === 'string';
      if (!observedExit || !(await adapter?.verifyStoppedProcessTree?.())) throw new Error(absent);
      this.assertWorkerLease(owner, id, generation, leaseId, true);
      if (this.owned(owner, id) !== record || record.adapter !== adapter || !terminal())
        throw new Error(absent);
      if (record.info.processStopped) return this.snapshot(record);
    }
    if (this.recordedLeaderAlive(record) || this.recordedGroupAlive(record))
      throw new Error(absent);
    if (record.processes?.some((child) => processIdentityAlive(child.pid, child.identity)))
      throw new Error('An observed native descendant is still alive; stop confirmation is refused');
    this.append(record, {
      type: 'session.closed',
      status: 'failed',
      text: 'Operator confirmed the missing native worker and its descendants are stopped',
      data: {
        processStopped: true,
        processStopReason: 'process-missing-attested',
        error: record.info.error,
      },
    });
    return this.snapshot(record);
  }

  private resumeCancellationPath(id: string, leaseId: string, commandId: string): string {
    if (!commandId.trim()) throw new Error('Native recovery command ID is required');
    const key = createHash('sha256')
      .update(JSON.stringify([id, leaseId, commandId]))
      .digest('hex');
    return join(this.root, 'cancelled-resumes', `${key}.json`);
  }

  async cancelWorker(
    owner: string,
    id: string,
    leaseId: string,
    generation?: string,
    sourceLeaseId?: string,
    resumeCommandId?: string,
  ): Promise<NativeWorkerCancelResult> {
    if (
      ![id, leaseId].every((value) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value))
    )
      throw new Error('Native worker reservation and lease must be lowercase UUIDs');
    const root = join(this.root, 'cancelled-workers');
    privateDirectory(root);
    const markerPath = join(root, `${id}.json`);
    const marker = existsSync(markerPath)
      ? readJson<{ owner: string; leaseId: string; generation?: string }>(markerPath)
      : undefined;
    const found = this.sessions.get(id);
    const record = found && this.hydrate(found);
    if (resumeCommandId !== undefined) {
      if (!generation)
        throw new Error('Native recovery cancellation requires its source generation');
      if (
        !record ||
        record.info.ownerPrincipalId !== owner ||
        record.info.workerLeaseId !== leaseId
      )
        throw new Error('Native recovery cancellation ownership changed');
      // Keep every operation fence. A later explicit recovery uses a different ID,
      // but must never make an older delayed request launchable again.
      privateDirectory(join(this.root, 'cancelled-resumes'));
      durableWrite(this.resumeCancellationPath(id, leaseId, resumeCommandId), { owner });
      if (record.info.generation !== generation)
        return {
          cancelled: false,
          reason: 'generation-changed',
          sessionId: id,
          leaseId,
          generation: record.info.generation,
        };
    }
    if (sourceLeaseId !== undefined) {
      if (
        !generation ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(sourceLeaseId) ||
        sourceLeaseId === leaseId
      )
        throw new Error(
          'Native handoff cancellation requires an exact source lease and generation',
        );
      if (record?.info.workerLeaseId === sourceLeaseId) {
        if (record.info.ownerPrincipalId !== owner || record.info.generation !== generation)
          throw new Error('Native handoff cancellation ownership changed');
        // Claim the reserved successor lease before stopping. A delayed transfer to
        // that lease now observes the same closed record; stale source commands fail.
        record.workerHistory.assertNewLease(leaseId);
        record.info.workerLeaseId = leaseId;
        try {
          this.persist(record);
        } catch (error) {
          record.workerLeaseError = error as Error;
          throw error;
        }
      }
    }
    if (
      marker &&
      (marker.owner !== owner ||
        (marker.leaseId !== leaseId && record?.info.workerLeaseId !== leaseId))
    )
      throw new Error('Native worker cancellation belongs to another owner or task lease');
    // A replay of an earlier cancel cannot stop an explicitly resumed generation.
    if (
      marker?.leaseId === leaseId &&
      record &&
      record.info.generation !== (generation ?? marker.generation)
    )
      return {
        cancelled: true,
        sessionId: id,
        leaseId,
        generation: generation ?? marker.generation,
      };
    if (record) {
      if (
        record.info.ownerPrincipalId !== owner ||
        record.info.workerLeaseId !== leaseId ||
        (generation !== undefined && record.info.generation !== generation)
      )
        throw new Error('Native worker cancellation ownership changed');
    } else if (generation && !marker) {
      throw new Error('Known native worker session is unavailable; stop cannot be confirmed');
    }
    const cancelledGeneration = record?.info.generation ?? generation ?? marker?.generation;
    // This durable tombstone also catches ensure calls still awaiting executable probes.
    durableWrite(markerPath, { owner, leaseId, generation: cancelledGeneration });
    if (record) await this.close(owner, id);
    return {
      cancelled: true,
      sessionId: id,
      leaseId,
      generation: cancelledGeneration,
      ...(record ? { session: this.snapshot(record) } : {}),
    };
  }

  transferWorker(
    owner: string,
    id: string,
    generation: string,
    leaseId: string,
    launch: NativeWorkerLaunch,
  ): NativeSessionInfo {
    this.assertAdmissionOpen();
    const record = this.owned(owner, id);
    if (record.workerLeaseError) throw record.workerLeaseError;
    if (
      record.info.generation !== generation ||
      !record.context.workerLaunchDigest ||
      !nativeWorkerLaunchMatchesDigest(record.context.workerLaunchDigest, launch)
    )
      throw new Error('Native worker handoff must preserve generation and launch configuration');
    const stopped =
      ['closed', 'failed'].includes(record.info.state) &&
      record.info.processStopped &&
      Boolean(record.info.nativeSessionId);
    if (
      !stopped &&
      record.info.workerModelQuestions !== effectiveModelQuestions(launch.modelQuestions)
    )
      throw new Error('Native worker question tool changed; stop and resume with a fresh launch');
    if (record.info.workerLeaseId === launch.leaseId) {
      this.upgradeWorkerLaunchDigest(record, launch);
      return this.snapshot(record);
    }
    this.assertWorkerLease(owner, id, generation, leaseId);
    if (
      (record.info.state !== 'idle' && !stopped) ||
      record.sending ||
      record.compacting ||
      record.pendingRequests.size ||
      [...record.commands.values()].some((command) => command.queued)
    )
      throw new Error(
        'Native worker handoff requires an idle session or a confirmed stopped session with no pending requests',
      );
    record.workerHistory.assertNewLease(launch.leaseId);
    record.info.workerLeaseId = launch.leaseId;
    record.context.workerLaunchDigest = nativeWorkerLaunchDigest(launch);
    try {
      this.persist(record);
    } catch (error) {
      // The write may have landed. Neither lease may submit more worker input until recovery.
      record.workerLeaseError = error as Error;
      throw error;
    }
    return this.snapshot(record);
  }

  /** Matching the legacy full launch is the only authority to upgrade its journal digest. */
  private upgradeWorkerLaunchDigest(record: SessionRecord, launch: NativeWorkerLaunch): void {
    const digest = nativeWorkerLaunchDigest(launch);
    if (record.context.workerLaunchDigest === digest) return;
    record.context.workerLaunchDigest = digest;
    try {
      this.persist(record);
    } catch (error) {
      record.workerLeaseError = error instanceof Error ? error : new Error(String(error));
      throw error;
    }
  }

  private append(record: SessionRecord, event: NativeEventInput): void {
    if (
      (event.type === 'text.delta' || event.type === 'thinking.delta') &&
      event.text &&
      Buffer.byteLength(JSON.stringify(event.text)) > 60 * 1024
    ) {
      for (const text of splitNativeText(event.text)) this.append(record, { ...event, text });
      return;
    }
    if (event.type === 'tool.output.delta') {
      if (!event.chunk) return;
      if (Buffer.byteLength(event.chunk) > MAX_TOOL_OUTPUT_DELTA_BYTES) {
        event = {
          ...event,
          chunk: appendToolOutputTail('', event.chunk, MAX_TOOL_OUTPUT_DELTA_BYTES),
        };
      }
    }
    event = compactEventDiagnostics(event);
    const structuredResult =
      event.type === 'turn.completed' &&
      event.status === 'completed' &&
      event.structuredResult &&
      event.structuredResult.schema === record.info.resultSchema
        ? nativeStructuredResult(event.structuredResult.schema, event.structuredResult.value)
        : undefined;
    const enriched: NativeSessionEvent = {
      ...event,
      structuredResult,
      sessionId: record.info.id,
      generation: record.info.generation,
      sequence: record.events.length + 1,
      at: new Date().toISOString(),
      ...(event.request
        ? { request: { ...event.request, id: `${record.info.generation}:${randomUUID()}` } }
        : {}),
    };
    if (event.type === 'command.submitted' || event.type === 'turn.started')
      record.info.nativeSessionHasInput = true;
    record.events.push(enriched);
    if (event.type === 'session.started' && event.nativeId) {
      record.info.nativeSessionId = event.nativeId;
      delete record.info.error;
      delete record.info.errorCode;
      delete record.info.errorUserAction;
    }
    if (event.type === 'session.started' && typeof event.data?.sessionPath === 'string')
      record.info.nativeSessionPath = event.data.sessionPath;
    if (event.type === 'turn.started' && record.info.state !== 'closing') {
      record.info.state = 'running';
      delete record.info.error;
      delete record.info.errorCode;
      delete record.info.errorUserAction;
    }
    if (event.type === 'error' && event.status === 'failed') record.info.state = 'closing';
    if (event.type === 'turn.completed') {
      if (record.info.state !== 'closing') record.info.state = 'idle';
      record.pendingRequests.clear();
      const settle = (command: StoredCommand) => {
        command.state = event.status === 'completed' ? 'completed' : 'failed';
        command.outcome = event.status;
      };
      const command = event.commandId && record.commands.get(event.commandId);
      if (command) {
        settle(command);
        command.structuredResult = structuredResult;
      }
      // Messages added to this turn end with it, so they never hold up queued input.
      for (const id of record.steering ?? []) {
        const steered = record.commands.get(id);
        if (steered && ['unknown', 'accepted'].includes(steered.state)) settle(steered);
      }
      record.steering?.clear();
    }
    if (event.type === 'session.closed') {
      if (event.data?.processStopped === true) record.info.processStopped = true;
      if (event.data?.exitCode === null || typeof event.data?.exitCode === 'number')
        record.info.exitCode = event.data.exitCode;
      if (event.data?.signal === null || typeof event.data?.signal === 'string')
        record.info.signal = event.data.signal;
      if (Array.isArray(event.data?.stderrTail))
        record.info.stderrTail = event.data.stderrTail
          .filter((line): line is string => typeof line === 'string')
          .slice(-50);
      if (record.info.processStopped)
        record.info.processStopReason =
          event.data?.processStopReason === 'process-missing-attested'
            ? 'process-missing-attested'
            : event.data?.processStopReason === 'process-missing'
              ? 'process-missing'
              : 'process-exit';
      record.info.state = event.status === 'failed' ? 'failed' : 'closed';
      if (event.status === 'failed') {
        const closedError = typeof event.data?.error === 'string' ? event.data.error : event.text;
        if (closedError) record.info.error ??= closedError;
      }
      if (event.status === 'failed')
        record.info.recovery ??= record.info.nativeSessionId
          ? 'Native runner stopped. Explicitly resume the saved identity after verifying its process group is stopped.'
          : 'Native runner stopped before its conversation identity was known. Automatic recovery is unavailable.';
      for (const command of record.commands.values())
        if (command.state === 'pending' && !command.queued) command.state = 'unknown';
      record.pendingRequests.clear();
      this.attachments.cleanupSession(record.info.id);
    }
    if (
      (event.type === 'approval.requested' || event.type === 'question.requested') &&
      event.nativeId
    )
      record.pendingRequests.set(enriched.request!.id, enriched);
    if (event.type === 'approval.resolved' && event.nativeId)
      for (const [id, pending] of record.pendingRequests)
        if (pending.nativeId === event.nativeId) {
          enriched.request = pending.request;
          const response = this.delivering.get(id);
          if (response) enriched.response = response;
          record.pendingRequests.delete(id);
        }
    if (event.type === 'command.accepted' && event.commandId) {
      const command = record.commands.get(event.commandId);
      if (command) {
        command.accepted = true;
        if (!['completed', 'failed'].includes(command.state)) command.state = 'accepted';
      }
    }
    this.persist(record, enriched);
    if (event.type === 'turn.completed') {
      const start = record.turnStart;
      record.turnStart = undefined;
      // Only once turn.completed is durable: its changes follow it in the journal.
      if (start) this.checkpointAfter(record, start);
      this.scheduleQueuedInput(record);
    }
  }

  private sessionRecord(owner: string, id: string): SessionRecord {
    const record = this.sessions.get(id);
    if (!record || record.info.ownerPrincipalId !== owner)
      throw Object.assign(new Error('Native session not found for this principal'), {
        code: 'NOT_FOUND',
      });
    return this.hydrate(record);
  }
  private owned(owner: string, id: string, observations?: ProcessMetadataCache): SessionRecord {
    const record = this.sessionRecord(owner, id);
    this.reconcileMissingProcess(record, observations);
    return record;
  }
  inspect(owner: string, id: string): NativeSessionInfo {
    return this.snapshot(this.sessionRecord(owner, id));
  }

  commandStatus(owner: string, id: string, commandId: string): NativeCommandObservation {
    const record = this.sessionRecord(owner, id);
    const command = record.commands.get(commandId);
    if (!command) return { session: this.snapshot(record) };
    const { text: _text, leaseId: _lease, ...receipt } = command;
    return { session: this.snapshot(record), receipt: structuredClone(receipt) };
  }

  /** Command acceptance observes receipt metadata, never a transcript read or a retry. */
  waitCommandStatus(
    owner: string,
    id: string,
    commandId: string,
    signal: AbortSignal,
  ): Promise<NativeCommandObservation> {
    const journal = this.conversation(owner, id);
    return new Promise((resolve, reject) => {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unlisten = () => {};
      const cleanup = () => {
        stopped = true;
        unlisten();
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        cleanup();
        reject(new Error('Native command observation connection closed'));
      };
      const sample = (deadline = false) => {
        if (stopped) return;
        const observed = this.commandStatus(owner, id, commandId);
        if (
          deadline ||
          observed.receipt?.accepted ||
          ['failed', 'unknown'].includes(observed.receipt?.state ?? '') ||
          ['closed', 'failed'].includes(observed.session.state)
        ) {
          cleanup();
          resolve(observed);
        }
      };
      unlisten = journal.listen(() => sample());
      signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => sample(true), 30_000);
      if (signal.aborted) abort();
      else sample();
    });
  }

  private reconcileMissingProcess(
    record: SessionRecord,
    observations?: ProcessMetadataCache,
  ): void {
    const pid = record.info.processPid;
    // A live adapter owns descendant cleanup. A recovered journal has no
    // adapter and needs absence of both the recorded PID and its group.
    if (
      !pid ||
      record.info.processStopped ||
      record.adapter ||
      record.startup ||
      this.recordedLeaderAlive(record, observations) ||
      this.recordedGroupAlive(record, observations)
    )
      return;
    const recorded = record.processes;
    if (!recorded) {
      record.info.error ??=
        'Native worker process is missing; descendant cleanup evidence is unavailable.';
      this.persist(record);
      return;
    }
    // Cached presence is enough for a passive read. Declaring cleanup complete is
    // authoritative, so recheck every identity without observations first.
    if (
      this.recordedLeaderAlive(record) ||
      this.recordedGroupAlive(record) ||
      recorded.some((child) => processIdentityAlive(child.pid, child.identity))
    )
      return;
    record.info.processStopped = true;
    record.info.error ??= 'Native worker process is missing; its exit was not observed.';
    this.append(record, {
      type: 'session.closed',
      status: 'failed',
      data: {
        processStopped: true,
        processStopReason: 'process-missing',
        error: record.info.error,
      },
    });
  }
  private snapshot(
    record: Pick<SessionRecord, 'info'> &
      Partial<Pick<SessionRecord, 'context' | 'workerLeaseError' | 'reservationError'>>,
  ): NativeSessionInfo {
    const unavailable = adapters[record.info.runner]?.adapter.resumeUnavailableReason?.(
      record.info.version,
    );
    return {
      ...record.info,
      ...(!record.workerLeaseError &&
      !record.reservationError &&
      record.context?.workerLaunchDigest?.startsWith('reviewer-v1:')
        ? { workerLaunchDigest: record.context.workerLaunchDigest }
        : {}),
      capabilities: {
        ...record.info.capabilities,
        // A host property, not the runner's: this host removes any session's queued input.
        cancelQueued: true,
        ...(record.info.workerManaged ? { approvalModes: undefined } : {}),
        ...(unavailable ? { resume: false, resumeUnavailableReason: unavailable } : {}),
      },
    };
  }
  /**
   * Move settled sessions' journals out of startup replay into `archive/` beside this root, for
   * run retention. Only a closed or failed session whose process is confirmed stopped, with no
   * pending request, open input or conversation listener, is archived; any other is kept with
   * its reason. Idempotent: an archived session reports so again.
   */
  archiveSessions(owner: string, ids: readonly string[]): NativeSessionArchiveReceipt[] {
    const archive = this.archiveDirectory();
    return ids.map((sessionId): NativeSessionArchiveReceipt => {
      const record = this.sessions.get(sessionId);
      if (!record) {
        return existsSync(join(archive, `${sessionId}.journal`))
          ? { sessionId, outcome: 'already-archived' }
          : { sessionId, outcome: 'missing' };
      }
      if (record.info.ownerPrincipalId !== owner)
        return { sessionId, outcome: 'kept', reason: 'owned by another principal' };
      const reason = !['closed', 'failed'].includes(record.info.state)
        ? `state ${record.info.state}`
        : !record.info.processStopped && (record.adapter || record.startup)
          ? 'live process'
          : record.info.processPid && !record.info.processStopped
            ? 'process stop unconfirmed'
            : record.pendingRequests.size ||
                record.sending ||
                record.configuring ||
                record.compacting ||
                record.turnEnd
              ? 'input in progress'
              : [...record.conversations.values()].some((journal) => journal.listenerCount)
                ? 'conversation open'
                : undefined;
      if (reason) return { sessionId, outcome: 'kept', reason };
      const destination = join(archive, `${sessionId}.journal`);
      // An archived journal is never replaced, even by a later session under the same id.
      if (existsSync(destination)) return { sessionId, outcome: 'kept', reason: 'archive exists' };
      privateDirectory(archive);
      const journal = join(this.root, `${sessionId}.journal`);
      renameSync(journal, destination);
      for (const directory of [this.root, archive]) {
        const fd = openSync(directory, 'r');
        try {
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
      this.archived.add(record);
      this.sessions.delete(sessionId);
      this.dormant.delete(record);
      this.persisted.delete(record);
      rmSync(this.summaryPath(journal), { force: true });
      this.attachments.cleanupSession(sessionId);
      return { sessionId, outcome: 'archived' };
    });
  }
  list(owner: string): NativeSessionInfo[] {
    return [...this.sessions.values()]
      .filter((record) => record.info.ownerPrincipalId === owner)
      .map((record) => {
        this.reconcileMissingProcess(record, this.processObservations);
        return this.snapshot(record);
      });
  }
  read(owner: string, id: string, after = 0, limit = 200) {
    const record = this.owned(owner, id, this.processObservations);
    if (!Number.isSafeInteger(after) || after < 0 || after > record.events.length)
      throw new Error('Invalid native event cursor');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new Error('Invalid native event limit');
    const events: NativeSessionEvent[] = [];
    let bytes = 0;
    for (const event of record.events.slice(after, after + limit)) {
      const size = Buffer.byteLength(JSON.stringify(event));
      if (events.length && bytes + size > 2 * 1024 * 1024) break;
      events.push(event);
      bytes += size;
    }
    return {
      session: this.snapshot(record),
      events,
      cursor: after + events.length,
      hasMore: after + events.length < record.events.length,
      commands: Array.from(
        record.commands.recentValues(),
        ({ text: _text, ...receipt }) => receipt,
      ),
      pendingRequests: [...record.pendingRequests.values()],
    };
  }
  readWorker(
    owner: string,
    id: string,
    leaseId: string,
    after?: number,
    limit?: number,
    generation?: string,
  ) {
    const record = this.owned(owner, id, this.processObservations);
    if (record.workerLeaseError) throw record.workerLeaseError;
    const result = record.workerHistory.read(
      leaseId,
      record.events,
      [...record.pendingRequests.values()],
      after,
      limit,
      generation,
    );
    return {
      ...result,
      session: this.snapshot({
        ...record,
        info: result.session,
        context:
          result.session.workerLeaseId === record.info.workerLeaseId &&
          result.session.generation === record.info.generation
            ? record.context
            : undefined,
      }),
    };
  }
  private findActiveSessionByName(
    owner: string,
    name: string,
    excludeSessionId?: string,
  ): SessionRecord | undefined {
    for (const candidate of this.sessions.values()) {
      if (this.archived.has(candidate)) continue;
      if (candidate.info.ownerPrincipalId !== owner) continue;
      if (candidate.info.workerManaged) continue;
      if (candidate.info.id === excludeSessionId) continue;
      if (candidate.info.state === 'closed' || candidate.info.state === 'failed') continue;
      if (candidate.info.name === name) return candidate;
    }
    return undefined;
  }

  private assertUniqueActiveName(owner: string, name: string, excludeSessionId?: string): void {
    const colliding = this.findActiveSessionByName(owner, name, excludeSessionId);
    if (colliding) {
      throw Object.assign(
        new Error(
          `Session name "${name}" is already in use by active session ${colliding.info.id}`,
        ),
        { code: 'INVALID_PARAMS' },
      );
    }
  }

  rename(owner: string, id: string, rawName: string | null): NativeSessionInfo {
    const record = this.owned(owner, id);
    this.assertUnmanagedSession(owner, id);
    const parsed = normalizeNativeSessionName(rawName);
    if (!parsed.ok) throw Object.assign(new Error(parsed.error), { code: 'INVALID_PARAMS' });
    const previousName = record.info.name;
    if (parsed.name !== undefined) {
      this.assertUniqueActiveName(owner, parsed.name, id);
      record.info.name = parsed.name;
    } else {
      delete record.info.name;
    }
    try {
      this.persist(record);
    } catch (error) {
      // Restore previous in-memory name if persistence failed before committing.
      if (previousName !== undefined) record.info.name = previousName;
      else delete record.info.name;
      throw error;
    }
    return this.snapshot(record);
  }

  async setApprovalMode(
    owner: string,
    id: string,
    mode: NativeApprovalMode,
  ): Promise<NativeSessionInfo> {
    this.assertAdmissionOpen();
    if (mode !== 'ask' && mode !== 'bypass') throw new Error('Unknown native approval mode');
    const record = this.owned(owner, id);
    this.assertUnmanagedSession(owner, id);
    if (
      !record.adapter?.setApprovalMode ||
      record.info.state !== 'idle' ||
      record.sending ||
      record.configuring ||
      record.compacting ||
      record.pendingRequests.size ||
      [...record.commands.values()].some(
        (command) =>
          command.generation === record.info.generation &&
          ['pending', 'unknown', 'accepted'].includes(command.state),
      )
    )
      throw new Error('Wait for an idle session with no pending input before changing approvals');
    record.configuring = true;
    record.info.approvalModePending = mode;
    try {
      // Write intent before the native setting. A lost acknowledgement must never send under
      // a policy different from the one displayed; an explicit idempotent setter can confirm it.
      this.persist(record);
      await record.adapter.setApprovalMode(mode);
      record.info.approvalMode = mode;
      delete record.info.approvalModePending;
      this.persist(record);
      return this.snapshot(record);
    } finally {
      record.configuring = false;
    }
  }

  async compactWorker(
    owner: string,
    id: string,
    generation: string,
    leaseId: string,
    request: NativeContextCompactionRequest,
  ): Promise<NativeContextCompactionRecord> {
    this.assertAdmissionOpen();
    this.assertWorkerLease(owner, id, generation, leaseId);
    const record = this.owned(owner, id);
    this.assertAccountCurrent(record);
    if (record.info.nativeSessionId !== request.nativeSessionId)
      throw new Error('Compaction must preserve the exact provider session');
    const focusSha256 = createHash('sha256').update(request.focus).digest('hex');
    const existing = record.info.contextCompactions?.find(
      (row) => row.operationId === request.operationId,
    );
    if (existing) {
      if (
        existing.lineageId !== request.lineageId ||
        existing.packetDigest !== request.packetDigest ||
        existing.nativeSessionId !== request.nativeSessionId ||
        existing.focusSha256 !== focusSha256
      )
        throw new Error('Compaction operation identity changed');
      return structuredClone(existing);
    }
    if (
      !record.adapter ||
      record.info.state !== 'idle' ||
      record.sending ||
      record.compacting ||
      record.configuring ||
      record.pendingRequests.size ||
      [...record.commands.values()].some(
        (c) => c.generation === generation && ['pending', 'unknown', 'accepted'].includes(c.state),
      )
    )
      throw new Error('Compaction requires an idle owned worker without pending input');
    const result: NativeContextCompactionRecord = {
      operationId: request.operationId,
      lineageId: request.lineageId,
      packetDigest: request.packetDigest,
      nativeSessionId: request.nativeSessionId,
      focusSha256,
      requestedAt: new Date().toISOString(),
      status: 'pending',
    };
    record.info.contextCompactions = [...(record.info.contextCompactions ?? []), result];
    if (!record.info.capabilities.contextCompaction || !record.adapter.compact) {
      result.status = 'unsupported';
      result.reason = 'Runner adapter has no structured context compaction capability';
      this.persist(record);
      return structuredClone(result);
    }
    record.compacting = request.operationId;
    try {
      this.persist(record);
      const evidence = await record.adapter.compact(request.focus);
      this.assertWorkerLease(owner, id, generation, leaseId, true);
      this.assertAccountCurrent(record);
      if (evidence.nativeSessionId !== request.nativeSessionId || !evidence.boundaryId)
        throw new Error('Compaction evidence belongs to another session');
      result.evidence = evidence;
      result.status = 'confirmed';
      this.persist(record);
    } catch (error) {
      // The provider may have compacted. Keep uncertainty; never resend this operation.
      this.assertWorkerLease(owner, id, generation, leaseId, true);
      result.status = 'unconfirmed';
      result.reason = error instanceof Error ? error.message : String(error);
      this.persist(record);
    } finally {
      record.compacting = undefined;
    }
    return structuredClone(result);
  }

  private updateConversation(
    record: Pick<
      SessionRecord,
      'info' | 'events' | 'commands' | 'pendingRequests' | 'workerHistory' | 'conversations'
    >,
    event?: NativeSessionEvent,
    metadataChanged = true,
  ): void {
    if (!event && !metadataChanged) return;
    const lease = record.info.workerLeaseId ?? '';
    const key = lease ? JSON.stringify([lease, record.info.generation]) : '';
    if (!record.conversations.has(key))
      record.conversations.set(key, new NativeConversationJournal(this.conversationGeneration));
    for (const [identity, journal] of record.conversations) {
      const previous = journal.metadata;
      if (identity !== key) {
        if (!journal.listenerCount) {
          record.conversations.delete(identity);
          continue;
        }
        // A resumed process can keep its lease. Freeze its predecessor before publishing
        // successor events, just as a released task lease freezes its journal window.
        if (previous && !journal.released)
          journal.commit({
            ...previous,
            events: [],
            pendingRequests: [],
            ...(previous.scope ? { scope: { ...previous.scope, released: true } } : {}),
          });
        continue;
      }
      if (event && !metadataChanged && previous) {
        journal.commit({
          ...previous,
          events: [event],
          cursor: event.sequence,
          ...(previous.scope ? { scope: { ...previous.scope, endAt: event.sequence } } : {}),
        });
        continue;
      }
      const page: NativeSessionReadResult = lease
        ? record.workerHistory.read(
            lease,
            record.events,
            [...record.pendingRequests.values()],
            journal.sequence || undefined,
            1,
          )
        : {
            session: this.snapshot(record),
            events: [],
            cursor: record.events.length,
            hasMore: false,
            commands: Array.from(
              record.commands.recentValues(),
              ({ text: _text, leaseId: _lease, ...receipt }) => receipt,
            ),
            pendingRequests: [...record.pendingRequests.values()],
          };
      page.session = this.snapshot({ info: page.session });
      page.events =
        event &&
        event.sequence > (page.scope?.startAfter ?? 0) &&
        event.sequence <= (page.scope?.endAt ?? page.cursor)
          ? [event]
          : [];
      page.cursor = page.scope?.endAt ?? record.events.length;
      page.hasMore = false;
      journal.commit(page);
    }
  }

  /** Observation is passive: it neither creates nor resumes the runner. */
  conversation(
    owner: string,
    id: string,
    leaseId?: string,
    generation?: string,
  ): NativeConversationJournal {
    const record = this.sessionRecord(owner, id);
    if (
      Boolean(record.info.workerManaged) !== Boolean(leaseId) ||
      Boolean(leaseId) !== Boolean(generation)
    )
      throw new Error('Worker conversations require their pinned history lease and generation');
    if (record.workerLeaseError) throw record.workerLeaseError;
    const key = leaseId ? JSON.stringify([leaseId, generation]) : '';
    let journal = record.conversations.get(key);
    if (!journal && leaseId && generation) {
      const metadata = record.workerHistory.read(
        leaseId,
        record.events,
        [],
        undefined,
        1,
        generation,
      );
      const end = metadata.scope!.endAt;
      let start = end,
        bytes = 0;
      while (start > metadata.scope!.startAfter && end - start < 128) {
        const size = Buffer.byteLength(JSON.stringify(record.events[start - 1]));
        if (bytes + size > 512 * 1024) break;
        bytes += size;
        start--;
      }
      const page = record.workerHistory.read(
        leaseId,
        record.events,
        [...record.pendingRequests.values()],
        start,
        128,
        generation,
      );
      journal = new NativeConversationJournal(this.conversationGeneration);
      journal.reset({
        ...page,
        session: this.snapshot({ info: page.session }),
        historyBefore: start,
        truncated: start > metadata.scope!.startAfter,
      });
      record.conversations.set(key, journal);
    }
    if (!journal) throw new Error('Native conversation history generation is unknown');
    return journal;
  }

  private assertAccountCurrent(record: SessionRecord): void {
    if (record.info.approvalModePending)
      throw new Error('Approval mode is unconfirmed; set it again before sending input');
    if (!record.info.profileId) return;
    assertNativeProfileCurrent({
      id: record.info.profileId,
      runner: record.info.runner,
      directory: record.context.profileDirectory,
      accountContextId: record.info.accountContextId,
      state: 'active',
    });
  }

  uploadAttachment(
    owner: string,
    id: string,
    payload: NativeAttachmentChunkPayload,
  ): NativeSessionAttachmentUploadResult {
    const record = this.owned(owner, id);
    this.assertAccountCurrent(record);
    if (['closing', 'closed', 'failed'].includes(record.info.state))
      throw new Error('Native session cannot accept attachments in its current state');
    const multimodal = nativeMultimodalCapabilities(
      record.info.runner,
      record.info.observedModel ?? record.info.model,
      record.info.capabilities,
    );
    if (!multimodal.supported) {
      throw new Error(
        multimodal.reason ??
          `Runner "${record.info.runner}" does not support multimodal attachments`,
      );
    }
    const validated = validateNativeAttachmentChunk(payload);
    if (!multimodal.kinds.includes(validated.kind)) {
      throw new Error(
        `Session ${record.info.runner}${record.info.model ? ` (${record.info.model})` : ''} does not support ${validated.kind} attachments`,
      );
    }
    return this.attachments.uploadChunk(record.info.id, payload);
  }

  private resolveTurnAttachments(
    record: SessionRecord,
    inputs?: NativeChatAttachmentInput[],
  ): NativeAdapterAttachment[] | undefined {
    if (!inputs?.length) return undefined;
    const multimodal = nativeMultimodalCapabilities(
      record.info.runner,
      record.info.observedModel ?? record.info.model,
      record.info.capabilities,
    );
    if (!multimodal.supported) {
      throw new Error(
        multimodal.reason ??
          `Runner "${record.info.runner}" does not support multimodal attachments`,
      );
    }
    const resolved = this.attachments.resolveForSend(record.info.id, inputs);
    for (const attachment of resolved) {
      if (!multimodal.kinds.includes(attachment.kind)) {
        throw new Error(
          `Session ${record.info.runner}${record.info.model ? ` (${record.info.model})` : ''} does not support ${attachment.kind} attachments`,
        );
      }
    }
    return resolved;
  }

  async send(
    owner: string,
    id: string,
    commandId: string,
    text: string,
    attachments?: NativeChatAttachmentInput[],
  ): Promise<NativeSessionSendResult> {
    const record = this.owned(owner, id);
    this.assertAccountCurrent(record);
    const normalizedAttachments = attachments?.length ? attachments : undefined;
    const existing = record.commands.get(commandId);
    if (existing) {
      if (
        existing.text !== text ||
        JSON.stringify(existing.attachments ?? []) !== JSON.stringify(normalizedAttachments ?? [])
      )
        throw new Error('Command ID already has different text');
      return {
        submitted: existing.submitted,
        accepted: existing.accepted,
        state: existing.state,
        commandId,
        ...(existing.queued ? { queued: true } : {}),
        ...(existing.steered ? { steered: true } : {}),
      };
    }
    // A fenced host takes no new input; a replay of a command it already has is answered above.
    this.assertAdmissionOpen();
    if (
      record.compacting ||
      record.info.contextCompactions?.some((row) => ['pending', 'unconfirmed'].includes(row.status))
    )
      throw new Error('Context compaction is unconfirmed; task input remains fenced');
    if (!record.adapter || ['starting', 'closing', 'closed', 'failed'].includes(record.info.state))
      throw new Error('Native session cannot accept input in its current state');
    const resolvedAttachments = this.resolveTurnAttachments(record, normalizedAttachments);
    if (
      record.info.state !== 'idle' ||
      record.sending ||
      [...record.commands.values()].some(
        (command) =>
          command.generation === record.info.generation &&
          ['pending', 'unknown', 'accepted'].includes(command.state),
      )
    ) {
      const queued: StoredCommand = {
        text,
        ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
        commandId,
        generation: record.info.generation,
        state: 'pending',
        queued: true,
        submitted: false,
        accepted: false,
        leaseId: record.info.workerLeaseId,
      };
      record.commands.set(commandId, queued);
      this.persist(record);
      return { commandId, queued: true, state: 'pending', submitted: false, accepted: false };
    }
    return this.submitCommand(
      record,
      {
        text,
        ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
        commandId,
        generation: record.info.generation,
        state: 'unknown',
        submitted: true,
        accepted: false,
        leaseId: record.info.workerLeaseId,
      },
      resolvedAttachments,
    );
  }

  /**
   * Steers a running turn. Runners with native mid-turn steer (`capabilities.steer`) receive the
   * message directly into the running turn; runners that support interruption only
   * (`capabilities.interrupt`) durably queue the message with `steered: true` (drained ahead of
   * ordinary queued input) and interrupt the active turn so it runs next. Otherwise it is an
   * ordinary send. The intent is journaled before the runner write, like any submission; a
   * refusal fails the command and nothing is resent.
   */
  async steer(
    owner: string,
    id: string,
    commandId: string,
    text: string,
    attachments?: NativeChatAttachmentInput[],
  ): Promise<NativeSessionSendResult> {
    const record = this.owned(owner, id);
    const adapter = record.adapter;
    const normalizedAttachments = attachments?.length ? attachments : undefined;
    const nativeSteer = Boolean(adapter?.steer && record.info.capabilities.steer);
    const interruptSteer =
      !nativeSteer && Boolean(adapter?.interrupt && record.info.capabilities.interrupt);
    if (
      record.commands.has(commandId) ||
      (!nativeSteer && !interruptSteer) ||
      record.info.state !== 'running' ||
      record.pendingRequests.size ||
      record.sending
    )
      return this.send(owner, id, commandId, text, normalizedAttachments);
    // A replay goes through send above, which answers it. Defensive: a fence is only taken with
    // no session running, and steering needs a running one.
    this.assertAdmissionOpen();
    this.assertAccountCurrent(record);
    if (
      record.compacting ||
      record.info.contextCompactions?.some((row) => ['pending', 'unconfirmed'].includes(row.status))
    )
      throw new Error('Context compaction is unconfirmed; task input remains fenced');
    const resolvedAttachments = this.resolveTurnAttachments(record, normalizedAttachments);
    if (interruptSteer) {
      const queued: StoredCommand = {
        text,
        ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
        commandId,
        generation: record.info.generation,
        state: 'pending',
        queued: true,
        submitted: false,
        accepted: false,
        steered: true,
        leaseId: record.info.workerLeaseId,
      };
      // Durable before interrupting so a crash or disconnect never loses the steered message.
      record.commands.set(commandId, queued);
      this.persist(record);
      try {
        await adapter!.interrupt();
      } catch (error) {
        // If the active turn ended cleanly in the race window, drain the queued steered input now.
        if (this.sessions.get(record.info.id)?.info.state === 'idle') {
          this.scheduleQueuedInput(record);
        } else {
          // Mark an unsubmitted queued command failed in the append-only journal so
          // scheduleQueuedInput never drains it and a client retry never creates duplicates.
          if (queued.queued && !queued.submitted && record.commands.get(commandId) === queued) {
            queued.queued = false;
            queued.state = 'failed';
            queued.outcome = 'failed';
            this.persist(record);
          }
          throw error;
        }
      }
      return {
        commandId,
        queued: true,
        state: queued.state,
        submitted: queued.submitted,
        accepted: queued.accepted,
        steered: true,
      };
    }
    const command: StoredCommand = {
      text,
      ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
      commandId,
      generation: record.info.generation,
      state: 'unknown',
      submitted: true,
      accepted: false,
      steered: true,
      leaseId: record.info.workerLeaseId,
    };
    record.commands.set(commandId, command);
    (record.steering ??= new Set()).add(commandId);
    const publicAttachments = toPublicAttachmentRefs(resolvedAttachments);
    // A crash after this durable reservation must never trigger a resend.
    this.append(record, {
      type: 'command.submitted',
      commandId,
      text,
      ...(publicAttachments ? { attachments: publicAttachments } : {}),
    });
    try {
      await adapter!.steer!(text, commandId, resolvedAttachments);
    } catch (error) {
      // Only a refusal proves the runner did not take it; a lost reply (exit, timeout) may have.
      const refused = error instanceof NativeRequestRefused;
      if (refused) {
        command.state = 'failed';
        command.outcome = 'failed';
      }
      this.append(record, {
        type: 'error',
        commandId,
        text: refused
          ? `The runner did not add the message to its turn: ${error.message}`
          : `No reply from the runner; whether it added the message is unknown: ${(error as Error).message}`,
      });
    }
    return {
      commandId,
      submitted: command.submitted,
      accepted: command.accepted,
      state: command.state,
      steered: true,
    };
  }

  private async submitCommand(
    record: SessionRecord,
    command: StoredCommand,
    preResolvedAttachments?: NativeAdapterAttachment[],
  ): Promise<NativeSessionSendResult> {
    // Resolve and validate staged attachments BEFORE reserving the command so local
    // attachment errors never leave an unconfirmed 'unknown' command receipt.
    const resolvedAttachments =
      preResolvedAttachments ?? this.resolveTurnAttachments(record, command.attachments);
    const publicAttachments = toPublicAttachmentRefs(resolvedAttachments);
    record.sending = true;
    record.info.state = 'waiting';
    const { text, commandId } = command;
    command.queued = false;
    command.state = 'unknown';
    command.submitted = true;
    record.commands.set(commandId, command);
    try {
      // The previous turn's changes come first, and nothing this turn writes can reach them.
      const deadline = Date.now() + NATIVE_CHECKPOINT_WAIT_MS;
      if (record.turnEnd) await this.finishTurnChanges(record, deadline);
      // A crash after this durable reservation must never trigger a resend.
      this.append(record, {
        type: 'command.submitted',
        commandId,
        text,
        ...(publicAttachments ? { attachments: publicAttachments } : {}),
      });
      await this.checkpointBefore(record, commandId, deadline);
      await record.adapter!.send(text, commandId, resolvedAttachments);
      return {
        submitted: command.submitted,
        accepted: command.accepted,
        state: command.state,
        commandId,
      };
    } catch (error) {
      this.persist(record);
      throw error;
    } finally {
      record.sending = false;
      this.scheduleQueuedInput(record);
    }
  }

  /**
   * Removes a command still waiting in the queue. Synchronous, like the queue's pick and the first
   * step of `submitCommand`: the event loop lets exactly one of removal and submission win.
   */
  cancelCommand(owner: string, id: string, commandId: string): NativeCommandReceipt {
    const record = this.owned(owner, id);
    const command = record.commands.get(commandId);
    if (!command) throw new Error('Native command is unknown to this session');
    if (command.outcome !== 'cancelled') {
      if (!command.queued || command.submitted)
        throw new Error('Native command is no longer queued: it was submitted or has settled');
      if (
        command.generation !== record.info.generation ||
        command.leaseId !== record.info.workerLeaseId
      )
        throw new Error('Queued input belongs to a different generation or worker lease');
      const { state } = command;
      command.queued = false;
      command.state = 'failed';
      command.outcome = 'cancelled';
      try {
        // Durable before the reply: a lost reply still leaves the message removed, never sent.
        this.persist(record);
      } catch (error) {
        // Not durable, so not removed: a host restart would still submit it. A retry persists.
        command.queued = true;
        command.state = state;
        delete command.outcome;
        throw error;
      }
    }
    const { text: _text, leaseId: _leaseId, attachments: _attachments, ...receipt } = command;
    return receipt;
  }

  private scheduleQueuedInput(record: SessionRecord): void {
    queueMicrotask(() => {
      if (
        this.sessions.get(record.info.id) !== record ||
        !record.adapter ||
        record.info.state !== 'idle' ||
        record.sending ||
        record.pendingRequests.size
      )
        return;
      if (
        [...record.commands.values()].some(
          (command) =>
            command.generation === record.info.generation &&
            !command.queued &&
            ['unknown', 'pending', 'accepted'].includes(command.state),
        )
      )
        return;
      const queuedCommands = [...record.commands.values()].filter(
        (command) => command.queued && command.generation === record.info.generation,
      );
      // Interrupt-backed steered commands jump ahead of ordinary queued follow-ups (FIFO within each).
      const next = queuedCommands.find((command) => command.steered) ?? queuedCommands[0];
      if (!next) return;
      let resolvedAttachments: NativeAdapterAttachment[] | undefined;
      try {
        this.assertAccountCurrent(record);
        if (next.leaseId !== record.info.workerLeaseId)
          throw new Error('Queued input belongs to a different worker lease');
        resolvedAttachments = this.resolveTurnAttachments(record, next.attachments);
      } catch (error) {
        next.queued = false;
        next.state = 'failed';
        this.append(record, {
          type: 'error',
          commandId: next.commandId,
          text: (error as Error).message,
        });
        return;
      }
      void this.submitCommand(record, next, resolvedAttachments).catch((error) => {
        // Delivery was reserved before touching stdin. Retain uncertainty and
        // expose the failure instead of retrying input that may have been sent.
        this.append(record, {
          type: 'error',
          commandId: next.commandId,
          text: `Queued input delivery failed: ${(error as Error).message}`,
        });
      });
    });
  }
  async respond(
    owner: string,
    id: string,
    requestId: string,
    response: NativeSessionResponse,
  ): Promise<void> {
    const record = this.owned(owner, id);
    this.assertAccountCurrent(record);
    const pending = record.pendingRequests.get(requestId);
    if (!record.adapter || !pending || pending.generation !== record.info.generation)
      throw new Error('Native request is stale or belongs to another session');
    if (
      pending.type === 'question.requested'
        ? !response.answers || !!response.decision
        : !response.decision || !!response.answers
    )
      throw new Error('Response does not match the pending interaction');
    if (pending.responseState) throw new Error('Native response outcome is unknown; do not resend');
    // Reserve durably before delivery. An uncertain decision cannot be applied twice.
    record.pendingRequests.set(requestId, { ...pending, responseState: 'unknown' });
    this.persist(record);
    this.delivering.set(
      requestId,
      response.answers ? { answers: response.answers } : { decision: response.decision },
    );
    try {
      await record.adapter.respond(pending.nativeId!, response);
    } finally {
      this.delivering.delete(requestId);
    }
  }
  async interrupt(owner: string, id: string): Promise<void> {
    const record = this.owned(owner, id);
    if (!['waiting', 'running'].includes(record.info.state))
      throw new Error('Native session has no running turn');
    await record.adapter!.interrupt();
  }
  async close(owner: string, id: string, options?: { ifIdle?: boolean }): Promise<void> {
    const record = this.owned(owner, id);
    const cancelQueued = () => {
      for (const command of record.commands.values()) {
        if (command.queued) {
          command.queued = false;
          command.state = 'failed';
          command.outcome = 'interrupted';
        }
      }
      this.persist(record);
    };
    if (record.info.state === 'closed' || record.info.state === 'failed') {
      if (record.info.processPid && !record.info.processStopped)
        throw new Error('Native process cleanup is unconfirmed; close outcome is unknown');
      cancelQueued();
      await this.dropCheckpoints(record);
      this.attachments.cleanupSession(record.info.id);
      return;
    }
    if (options?.ifIdle) {
      const hasQueuedOrPendingCommand = [...record.commands.values()].some(
        (command) => command.queued === true || command.state === 'pending',
      );
      if (
        record.info.state !== 'idle' ||
        record.pendingRequests.size > 0 ||
        hasQueuedOrPendingCommand ||
        Boolean(record.turnEnd)
      ) {
        throw Object.assign(
          new Error('Cannot close native session while a turn, request, or queued input is active'),
          { code: 'NATIVE_SESSION_BUSY' },
        );
      }
    }
    record.info.state = 'closing';
    this.persist(record);
    // The last turn's changes are reported before the session closes.
    if (record.turnEnd)
      await this.finishTurnChanges(record, Date.now() + NATIVE_CHECKPOINT_WAIT_MS);
    if (!record.adapter && record.startup) {
      record.startupAbort?.abort();
      try {
        await record.startup;
      } catch (error) {
        // Startup rejection is expected after cancellation only when the process
        // adapter has independently confirmed that its entire owned tree stopped.
        if (record.info.processStopped && ['closed', 'failed'].includes(record.info.state)) {
          cancelQueued();
          await this.dropCheckpoints(record);
          this.attachments.cleanupSession(record.info.id);
          return;
        }
        throw error;
      }
    }
    const adapter = record.adapter ?? (await record.startup);
    await adapter?.close();
    if (record.info.processPid && !record.info.processStopped)
      throw new Error('Native process cleanup is unconfirmed; close outcome is unknown');
    cancelQueued();
    if (!['closed', 'failed'].includes(this.owned(owner, id).info.state))
      this.append(record, { type: 'session.closed' });
    await this.dropCheckpoints(record);
    this.attachments.cleanupSession(record.info.id);
  }

  /**
   * The session's checkpoints, opened once and found again after a host restart (they are kept
   * under the session's refs). A failure to open is not kept: the next use tries again.
   */
  private checkpointsOf(record: SessionRecord): Promise<NativeCheckpoints | undefined> {
    if (!record.checkpoints) {
      const opened = NativeCheckpoints.open(record.info.cwd, record.info.id, {
        indexDir: this.checkpointDirectory(record),
      });
      record.checkpoints = opened;
      opened.catch(() => {
        if (record.checkpoints === opened) record.checkpoints = undefined;
      });
    }
    return record.checkpoints;
  }

  private checkpointDirectory(record: SessionRecord): string {
    return join(this.root, 'checkpoints', record.info.id);
  }

  /** Waits until `deadline` for the last turn's `turn.changes`; later, reports it unavailable. */
  private async finishTurnChanges(record: SessionRecord, deadline: number): Promise<void> {
    const end = record.turnEnd;
    if (!end) return;
    const left = Math.max(0, deadline - Date.now());
    if (
      (await withinMs(
        end.done.then(() => true),
        left,
      )) === undefined
    )
      end.abandon(
        `The checkpoint after this turn took longer than ${NATIVE_CHECKPOINT_WAIT_MS / 1000} s`,
      );
  }

  /**
   * The checkpoint a turn starts from, before the runner write. Delivery waits for it until
   * `deadline`; slower, the turn reports its changes unavailable and the late result is unused.
   */
  private async checkpointBefore(
    record: SessionRecord,
    commandId: string,
    deadline: number,
  ): Promise<void> {
    record.turnStart = undefined;
    // A read-only checkout is never written, so its turns change nothing to checkpoint.
    if (record.readOnlyCheckout) return;
    const late = {
      commandId,
      unavailable: `The checkpoint before this turn took longer than ${NATIVE_CHECKPOINT_WAIT_MS / 1000} s`,
    };
    // The previous turn's checkpoint used the whole wait: none is started that would go unused.
    if (Date.now() >= deadline) {
      if (record.checkpoints) record.turnStart = late;
      return;
    }
    // `null`: the working directory is not in a Git working tree, so its turns report nothing.
    const taken = (async () => {
      const checkpoints = await this.checkpointsOf(record);
      return checkpoints ? { from: await checkpoints.take() } : null;
    })().catch((error: unknown) => ({
      unavailable: `The checkpoint before this turn failed: ${(error as Error).message}`,
    }));
    const start = await withinMs(taken, Math.max(0, deadline - Date.now()));
    if (start === undefined) record.turnStart = late;
    else if (start) record.turnStart = { commandId, ...start };
  }

  /** The turn's checkpoint after it, and `turn.changes` between the two, once. */
  private checkpointAfter(
    record: SessionRecord,
    start: NonNullable<SessionRecord['turnStart']>,
  ): void {
    let reported = false;
    const report = (changes: NativeTurnChanges) => {
      if (reported || this.sessions.get(record.info.id) !== record) return;
      reported = true;
      if (record.turnEnd === end) record.turnEnd = undefined;
      this.append(record, { type: 'turn.changes', commandId: start.commandId, changes });
    };
    const end: NonNullable<SessionRecord['turnEnd']> = {
      done: Promise.resolve(),
      abandon: (reason) => report({ files: [], unavailable: reason }),
    };
    record.turnEnd = end;
    end.done = (async () => {
      try {
        const checkpoints = start.from && (await record.checkpoints);
        report(
          start.from && checkpoints
            ? await checkpoints.changes(start.from, await checkpoints.take())
            : { files: [], unavailable: start.unavailable ?? 'No checkpoint before this turn' },
        );
      } catch (error) {
        report({
          files: [],
          unavailable: `The checkpoint after this turn failed: ${(error as Error).message}`,
        });
      }
    })();
  }

  /** Deletes the session's checkpoints; a failure is shown and the next close tries again. */
  private async dropCheckpoints(record: SessionRecord): Promise<void> {
    // A session that never took one (outside Git, read-only, no turn) has no index directory.
    if (!record.checkpoints && !existsSync(this.checkpointDirectory(record))) return;
    try {
      await (await this.checkpointsOf(record))?.remove();
    } catch (error) {
      this.append(record, {
        type: 'error',
        text: `This session's checkpoints were not deleted: ${(error as Error).message}. Close it again to retry.`,
      });
    }
  }
}
