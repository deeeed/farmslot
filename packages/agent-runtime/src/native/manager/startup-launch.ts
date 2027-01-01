import type {
  NativeProfileInfo,
  NativeSessionAdvertisedCommand,
  NativeSessionCreateParams,
  NativeSessionInfo,
} from '@farmslot/protocol';

import { sessionWorkRoot, workStoreId } from '../../observable-work/root.js';
import { AcpRpcError } from '../acp-rpc.js';
import {
  ACP_AUTH_REQUIRED_CODE,
  detectNativeAuthFailureDetail,
  formatTerminalDiagnostics,
  NativeRunnerAuthError,
  RUNNER_AUTH_REQUIRED_CODE,
} from '../auth-error.js';
import { applySessionCommandsUpdate, extractErrorStringArray } from '../commands.js';
import { sessionInstructions } from '../observable-work-rule.js';
import type { NativeProcessSpawned } from '../process.js';
import type { ProcessIdentity } from '../process-tree.js';
import type { NativeProcessSandbox } from '../review-sandbox.js';
import { recordSessionFarmHome } from '../session-farm-home.js';
import { bindSessionTask, SESSION_TASK_DIR_ENV } from '../session-task-dir.js';
import type { NativeEventInput } from '../types.js';
import type { NativeWorkerLaunch } from '../worker-launch.js';

import { snapshotSession } from './conversation-view.js';
import { appendSessionEvent } from './events.js';
import { scheduleQueuedInput } from './input-queue.js';
import { persistRecord } from './journal.js';
import { stopSessionTaskWatch, watchSessionTask } from './session-task-watch.js';
import type { NativeRunnerTransport } from './startup-validation.js';
import { type ManagerState, markFailed, type SessionRecord } from './types.js';

const processKey = (process: ProcessIdentity) => `${process.pid}:${process.identity}`;

// ADR-079 server-injected native identity. Launch callers can never set these keys
// (`BLOCKED_NATIVE_SESSION_ENV_KEYS`), so the supervisor and host own their values.
export const NATIVE_SESSION_IDENTITY_ENV_KEYS = [
  'FARMSLOT_NATIVE_EXECUTION_NODE_ID',
  'FARMSLOT_NATIVE_SESSION_ID',
] as const;

/**
 * The supervisor serves many sessions, so it carries only its node id. A session id inherited from
 * the process that started it (a gateway run inside a chat session) must not leak into its host,
 * and neither may that session's own Observable Work root.
 */
export function nativeSupervisorEnvironment(
  environment: NodeJS.ProcessEnv,
  executionNodeId: string,
): NodeJS.ProcessEnv {
  const { FARMSLOT_NATIVE_SESSION_ID: inherited, ...rest } = environment;
  if (inherited !== undefined) delete rest.OBSERVABLE_WORK_ROOT;
  return { ...rest, FARMSLOT_NATIVE_EXECUTION_NODE_ID: executionNodeId };
}

/** Child agent processes learn the session they run in; these values win over inherited ones. */
export function nativeSessionIdentityEnvironment(
  environment: NodeJS.ProcessEnv,
  executionNodeId: string,
  sessionId: string,
): NodeJS.ProcessEnv {
  return {
    ...environment,
    FARMSLOT_NATIVE_EXECUTION_NODE_ID: executionNodeId,
    FARMSLOT_NATIVE_SESSION_ID: sessionId,
  };
}

/**
 * Record the runner's live process tree. A snapshot is the whole owned tree, so a recorded child
 * missing from it has exited and is dropped; the leader stays for cleanup evidence.
 */
export function recordProcessSnapshot(
  state: ManagerState,
  record: SessionRecord,
  snapshot: ProcessIdentity[],
): void {
  const live = new Set(snapshot.map(processKey));
  const recorded = record.processes ?? [];
  const kept = recorded.filter(
    (process) => live.has(processKey(process)) || process.pid === record.info.processPid,
  );
  const known = new Set(kept.map(processKey));
  const added = snapshot.filter((process) => !known.has(processKey(process)));
  if (record.processes === undefined || added.length || kept.length !== recorded.length) {
    record.processes = [...kept, ...added];
    persistRecord(state, record);
  }
}

async function observeSignedOutAuthDetail(
  observe: NonNullable<NativeRunnerTransport['account']['observe']>,
  options: { cwd: string; executable: string; env: NodeJS.ProcessEnv },
  terminalDiagnostic: string | undefined,
): Promise<string | undefined> {
  try {
    const observed = await observe(options);
    if (observed.login === 'signed-out') {
      return terminalDiagnostic ?? 'CLI is not signed in';
    }
    return undefined;
  } catch {
    // Account observation failure must never mask the original startup error.
    return undefined;
  }
}

function hasStructuredNonAuthErrorCode(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 && code !== RUNNER_AUTH_REQUIRED_CODE;
}

async function handleStartupError(options: {
  state: ManagerState;
  record: SessionRecord;
  params: NativeSessionCreateParams;
  transport: NativeRunnerTransport;
  resolved: { executable: string; version: string };
  runnerEnvironment: NodeJS.ProcessEnv;
  profile?: NativeProfileInfo;
  workerLaunch?: NativeWorkerLaunch;
  error: unknown;
}): Promise<never> {
  const {
    state,
    record,
    params,
    transport,
    resolved,
    runnerEnvironment,
    profile,
    workerLaunch,
    error,
  } = options;
  const info = record.info;
  stopSessionTaskWatch(record);
  const errorStdoutLines = extractErrorStringArray(error, 'stdoutLines');
  const errorStderrTail = extractErrorStringArray(error, 'stderrTail');
  const terminalDiagnostic = formatTerminalDiagnostics(
    info.stderrTail?.length ? info.stderrTail : errorStderrTail,
    errorStdoutLines,
  );
  let authDetail = detectNativeAuthFailureDetail({ error });
  const isNonAuthAcpError = error instanceof AcpRpcError && error.code !== ACP_AUTH_REQUIRED_CODE;
  const hasStructuredNonAuthCode = hasStructuredNonAuthErrorCode(error);
  // A start its own close aborted failed for that reason; asking the account would only hold it up.
  const aborted = record.startupAbort?.signal.aborted;
  if (
    !authDetail &&
    !aborted &&
    // Asking the account runs the runner outside the capsule, against the operator's login.
    !workerLaunch?.blind &&
    !isNonAuthAcpError &&
    !hasStructuredNonAuthCode &&
    transport.account.observe
  ) {
    authDetail = await observeSignedOutAuthDetail(
      transport.account.observe,
      { cwd: params.cwd, executable: resolved.executable, env: runnerEnvironment },
      terminalDiagnostic,
    );
  }
  const baseError = error instanceof Error ? error : new Error(String(error));
  const finalError = authDetail
    ? new NativeRunnerAuthError({
        runner: params.runner,
        node: state.executionNodeId,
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
  // Closed and resumed meanwhile: the session's journal belongs to its new run.
  if (state.sessions.get(info.id) !== record) throw finalError;
  // The session may have been closed while this start was still failing; the error is kept.
  if (!record.closedAfterEnd) markFailed(info);
  info.error = finalError.message;
  if (finalError instanceof NativeRunnerAuthError) {
    info.errorCode = finalError.code;
    info.errorUserAction = finalError.userAction;
  } else {
    delete info.errorCode;
    delete info.errorUserAction;
  }
  appendSessionEvent(state, record, { type: 'error', text: finalError.message });
  throw finalError;
}

/**
 * A run worker keeps the task its launcher gave it; a chat gets only its own attached one. A blind
 * worker's environment is already final: its allowlist has no session identity.
 *
 * A chat reports its Observable Work to a root of its own, so chats that share a checkout never show
 * each other's units. Only its caller can name another one: a root this host inherited is not its.
 * It is in the host's own state directory, where the observer looks: a named profile has another HOME.
 */
function launchEnvironment(
  state: ManagerState,
  environment: NodeJS.ProcessEnv,
  record: SessionRecord,
  callerEnv: NativeSessionCreateParams['env'],
  workerLaunch?: NativeWorkerLaunch,
): NodeJS.ProcessEnv {
  const { info } = record;
  if (workerLaunch?.blind) return environment;
  const identified = nativeSessionIdentityEnvironment(environment, state.executionNodeId, info.id);
  recordSessionFarmHome(state.root, info.id, identified, info.cwd);
  if (workerLaunch) return identified;
  const reporting = {
    ...identified,
    OBSERVABLE_WORK_ROOT: callerEnv?.OBSERVABLE_WORK_ROOT ?? sessionWorkRoot(info.id),
  };
  info.observableWorkStore = workStoreId(reporting);
  const bound = bindSessionTask(reporting, info);
  const taskDir = bound[SESSION_TASK_DIR_ENV];
  if (taskDir) watchSessionTask(state, record, taskDir);
  return bound;
}

function recordSpawn(state: ManagerState, record: SessionRecord): NativeProcessSpawned {
  return (pid, identity, detachedGroupsAlive) => {
    record.detachedGroupsAlive = detachedGroupsAlive;
    record.info.processPid = pid;
    record.info.processIdentity = identity;
    record.info.processStopped = false;
    persistRecord(state, record);
  };
}

function recordAdapterEvent(state: ManagerState, record: SessionRecord) {
  return (event: NativeEventInput): void => {
    if (event.type === 'session.closed') record.adapterEnded = true;
    appendSessionEvent(state, record, event);
  };
}

export async function launchAdapter(options: {
  state: ManagerState;
  record: SessionRecord;
  params: NativeSessionCreateParams;
  transport: NativeRunnerTransport;
  resolved: { executable: string; version: string };
  mode: NativeSessionInfo['mode'];
  effort: string | undefined;
  discoveredSkills: NativeSessionAdvertisedCommand[];
  runnerEnvironment: NodeJS.ProcessEnv;
  filesystemPolicy: NativeWorkerLaunch['filesystemPolicy'];
  processSandbox?: NativeProcessSandbox;
  profile?: NativeProfileInfo;
  workerLaunch?: NativeWorkerLaunch;
  allowAccountSwitch?: boolean;
}): Promise<NativeSessionInfo> {
  const {
    state,
    record,
    params,
    transport,
    resolved,
    mode,
    effort,
    discoveredSkills,
    runnerEnvironment,
    filesystemPolicy,
    processSandbox,
    profile,
    workerLaunch,
  } = options;
  const info = record.info;
  try {
    // A read-only checkout is never written, so its turns change nothing to checkpoint.
    // A blind worker controls its checkout's Git configuration, so the host never runs Git there.
    record.readOnlyCheckout = !!filesystemPolicy || !!workerLaunch?.blind;
    record.startupAbort = new AbortController();
    const { env: callerEnv, observableWork: _guidance, ...adapterParams } = params;
    record.startup = transport.adapter.start(
      {
        ...adapterParams,
        ...(options.allowAccountSwitch ? { allowAccountSwitch: true } : {}),
        skillInstructions: sessionInstructions(discoveredSkills, info),
        resultSchema: info.resultSchema,
        signal: record.startupAbort.signal,
        mode,
        model: info.model,
        effort,
        approvalMode: info.approvalMode,
        onSpawn: recordSpawn(state, record),
        onProcessSnapshot: (snapshot) => recordProcessSnapshot(state, record, snapshot),
        onCommands: (commands) => {
          if (applySessionCommandsUpdate(info, discoveredSkills, commands))
            persistRecord(state, record);
        },
        executable: resolved.executable,
        env: launchEnvironment(state, runnerEnvironment, record, callerEnv, workerLaunch),
        processSandbox,
        ...(workerLaunch
          ? {
              effort: workerLaunch.effort,
              safetyTier: workerLaunch.safetyTier,
              approvalPolicy: workerLaunch.approvalPolicy,
              modelQuestions: workerLaunch.modelQuestions,
              harnessProfileId: workerLaunch.harnessProfileId,
              filesystemPolicy,
              ...(filesystemPolicy
                ? {
                    shellEnvironmentNames: [
                      ...Object.keys(workerLaunch.environment.set),
                      'DISABLE_OMX',
                      'DISABLE_OMC',
                      'FARMSLOT_SIGNAL_ATTEMPT_ID',
                      ...NATIVE_SESSION_IDENTITY_ENV_KEYS,
                    ],
                  }
                : {}),
            }
          : {}),
      },
      recordAdapterEvent(state, record),
    );
    record.adapter = await record.startup;
    info.nativeSessionId = record.adapter.nativeSessionId;
    // Preserve info.model as the original requested configuration so idempotent retries match.
    if (record.adapter.model) info.observedModel = record.adapter.model;
    if (record.adapter.availableCommands?.length)
      applySessionCommandsUpdate(info, discoveredSkills, record.adapter.availableCommands);
    if (record.adapter.capabilities)
      info.capabilities = {
        ...record.adapter.capabilities,
        resumeAcrossWorkspaces: info.capabilities.resumeAcrossWorkspaces,
      };
    if (info.state === 'starting') info.state = 'idle';
    delete info.resumesOnInput;
    delete info.hostStoppedAt;
    delete info.error;
    delete info.errorCode;
    delete info.errorUserAction;
    persistRecord(state, record);
    scheduleQueuedInput(state, record);
    return snapshotSession(record);
  } catch (error) {
    return handleStartupError({
      state,
      record,
      params,
      transport,
      resolved,
      runnerEnvironment,
      profile,
      workerLaunch,
      error,
    });
  }
}
