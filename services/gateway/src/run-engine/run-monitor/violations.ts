// Violation detection for native and tmux workers (stuck, waiting, runner blockers, questions).
import {
  type AgentRole,
  detectNativeSnapshotContextTooLarge,
  Events,
  leadDrivenState,
  type MonitorViolation,
} from '@farmslot/protocol';

import { resolveAgentTarget } from '../../agents/contexts.js';
import { loadSlotVars } from '../../core/config.js';
import { readNativeWorkerSnapshot } from '../../runners/native/worker-control.js';
import { evaluateMonitorStuckForRunner } from '../../runners/observability-progress.js';
import { paneOpenQuestion } from '../../runners/pane-state-script.js';
import {
  getRunnerObservability,
  runnerLineLooksWaiting,
  stripRunnerNoise,
} from '../../runners/registry.js';
import { getRun } from '../../runs/store.js';
import { reportRunnerProgressWarning } from '../progress-warning.js';
import { nativePendingRequestText, trackOpenQuestion } from '../worker-question.js';

import { capturePaneContent } from './liveness.js';
import { monitorRunnerBlockerViolation } from './nudges.js';
import { broadcastMonitorEvent } from './runtime.js';
import { inactivityStartMs, type MonitorConfig, type MonitorState, simpleHash } from './types.js';

async function detectNativeViolations(
  runId: string,
  slotId: string,
  state: MonitorState,
  config: MonitorConfig,
  now: number,
  role?: AgentRole,
  contextId?: string,
): Promise<MonitorViolation[]> {
  const violations: MonitorViolation[] = [];
  const snapshot = await readNativeWorkerSnapshot(runId, role, contextId);
  // HTTP 413 (`context-too-large`) fails fast into a blocked decision — never emit stuck nudges.
  if (detectNativeSnapshotContextTooLarge(snapshot)) return violations;
  if (snapshot.session.state === 'running' && !snapshot.pendingRequests.length) {
    state.lastStructuredProgressAt = now;
  }
  // Permission/question requests belong to the user. A monitor nudge cannot answer them.
  const question = nativePendingRequestText(snapshot.pendingRequests);
  trackOpenQuestion(state, question, true);
  if (question !== null) return violations;
  // The lead has the next move; an idle worker is what this run expects.
  if (leadDrivenState(getRun(runId))?.waitingOn === 'lead') return violations;
  if (
    snapshot.session.state === 'idle' &&
    !snapshot.pendingRequests.length &&
    now - inactivityStartMs(state) > config.stuckTimeoutMs
  ) {
    violations.push({
      slotId,
      role,
      contextId,
      type: 'stuck',
      message: `Native worker idle without a terminal task signal for ${Math.round((now - state.lastStructuredProgressAt) / 60000)} minutes`,
      nudgeSent: null,
      timestamp: new Date(now).toISOString(),
    });
  }
  return violations;
}

function detectTmuxWaitingViolation(options: {
  paneContent: string;
  runner: string | null | undefined;
  state: MonitorState;
  stuckKind: string;
  now: number;
  slotId: string;
  role?: AgentRole;
  contextId?: string;
}): MonitorViolation | null {
  const { paneContent, runner, state, stuckKind, now, slotId, role, contextId } = options;
  const strippedContent = stripRunnerNoise(paneContent, runner);
  const paneHash = simpleHash(strippedContent);

  // Waiting still uses the composer prompt (permission / input gates). Stuck
  // never does — Cursor queues orchestrator text as a follow-ups overlay while
  // a tool is running, and that overlay is not idleness.
  if (paneHash !== state.lastPaneHash) {
    state.lastPaneHash = paneHash;
    state.lastPaneChangeAt = now;
  }

  const sincePaneChange = now - state.lastPaneChangeAt;

  // Waiting: input prompt visible in the last few content lines. Scan the
  // last 5 stripped lines rather than just the tail — Claude Code renders
  // `❯` inside a bordered prompt box, so the `❯` line isn't always last
  // even after footer stripping.
  const strippedLines = strippedContent
    .trim()
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const tailLines = strippedLines.slice(-5);
  const promptLine = tailLines.find((line) => runnerLineLooksWaiting(line, runner));
  if (
    promptLine &&
    sincePaneChange > 3 * 60_000 &&
    stuckKind !== 'making-progress' &&
    stuckKind !== 'unproven'
  ) {
    return {
      slotId,
      role,
      contextId,
      type: 'waiting',
      message: `Agent waiting for input: "${promptLine.slice(0, 60)}"`,
      nudgeSent: null,
      timestamp: new Date().toISOString(),
    };
  }
  return null;
}

async function detectTmuxViolations(
  runId: string,
  slotId: string,
  state: MonitorState,
  config: MonitorConfig,
  now: number,
  role?: AgentRole,
  contextId?: string,
): Promise<MonitorViolation[]> {
  const violations: MonitorViolation[] = [];
  const vars = await loadSlotVars(slotId);
  const runner = getRun(runId)?.metrics.runner;
  const target = await resolveAgentTarget(slotId, { runId, role, contextId });
  const questionReader = getRunnerObservability(target.runner ?? runner)?.getPendingQuestion;
  const reading = questionReader ? await questionReader(vars, target.target) : undefined;
  if (reading?.value) {
    trackOpenQuestion(state, reading.value, true);
    return violations;
  }
  const paneContent = await capturePaneContent(vars, runId, role, contextId);
  const runnerBlocker = monitorRunnerBlockerViolation({
    paneContent,
    runner,
    slotId,
    role,
    contextId,
    timestamp: new Date(now).toISOString(),
  });
  if (runnerBlocker) {
    state.openQuestion = undefined;
    return [runnerBlocker];
  }
  // No structured question does not rule out an existing permission gate.
  const question = paneOpenQuestion(paneContent);
  trackOpenQuestion(state, question);
  if (question !== null) return violations;
  const stuckState = await evaluateMonitorStuckForRunner({
    vars,
    target: target.target,
    runner,
    now,
    lastProgressAt: inactivityStartMs(state),
    stuckTimeoutMs: config.stuckTimeoutMs,
  });
  if (reportRunnerProgressWarning(runId, 'monitor', stuckState.turnState, now))
    broadcastMonitorEvent(Events.RUN_UPDATED, { run: getRun(runId) });
  if (stuckState.kind === 'making-progress')
    state.lastStructuredProgressAt = stuckState.lastProgressAt;
  if (stuckState.stuck) {
    const sinceProgress = now - stuckState.lastProgressAt;
    violations.push({
      slotId,
      role,
      contextId,
      type: 'stuck',
      message: `No structured runner activity for ${Math.round(sinceProgress / 60000)} minutes`,
      nudgeSent: null,
      timestamp: new Date().toISOString(),
    });
  }

  const waitingViolation = detectTmuxWaitingViolation({
    paneContent,
    runner,
    state,
    stuckKind: stuckState.kind,
    now,
    slotId,
    role,
    contextId,
  });
  if (waitingViolation) violations.push(waitingViolation);
  return violations;
}

export async function detectViolations(
  runId: string,
  slotId: string,
  state: MonitorState,
  config: MonitorConfig,
  role?: AgentRole,
  contextId?: string,
): Promise<MonitorViolation[]> {
  const now = Date.now();
  try {
    if (getRun(runId)?.transport === 'native') {
      return await detectNativeViolations(runId, slotId, state, config, now, role, contextId);
    }
    return await detectTmuxViolations(runId, slotId, state, config, now, role, contextId);
  } catch (err) {
    state.openQuestion = undefined;
    console.warn(
      `[run-monitor] violation detection failed for run ${runId.slice(0, 8)} role=${role ?? '-'}: ${(err as Error).message}`,
    );
    return [];
  }
}
