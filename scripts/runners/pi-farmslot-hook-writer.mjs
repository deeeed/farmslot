// Writes Claude-shaped hooks.jsonl records from PI lifecycle events.
// Keep digest helpers in sync with services/gateway/src/runners/observability-prompt-digest.ts
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { deriveLastToolProgressAt } from './hook-progress.mjs';

export function normalizeInstructionText(value) {
  return String(value)
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/([/-])\s+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function instructionNeedle(message) {
  return normalizeInstructionText(message).slice(0, 160);
}

export function runnerPromptDigest(message) {
  return crypto.createHash('sha1').update(instructionNeedle(message)).digest('hex').slice(0, 16);
}

function loadSentinel(sentDir, digest) {
  const full = path.join(sentDir, `${digest}.json`);
  if (!fs.existsSync(full)) return null;
  try {
    const body = JSON.parse(fs.readFileSync(full, 'utf8'));
    return { digest: body.digest || digest, sentAt: body.sentAt };
  } catch {
    // Corrupt sentinel must not drop the hook write.
    return null;
  }
}

function matchSentinelForPrompt(sentDir, promptText) {
  const needle = instructionNeedle(promptText);
  const expectedDigest = runnerPromptDigest(promptText);
  const exact = loadSentinel(sentDir, expectedDigest);
  if (exact) return exact;
  let files = [];
  try {
    files = fs.readdirSync(sentDir).filter((name) => name.endsWith('.json'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  for (const file of files) {
    let body;
    try {
      body = JSON.parse(fs.readFileSync(path.join(sentDir, file), 'utf8'));
    } catch {
      continue;
    }
    const prompt = typeof body.prompt === 'string' ? body.prompt : '';
    if (
      needle &&
      prompt &&
      (prompt === needle || needle.startsWith(prompt) || prompt.startsWith(needle))
    ) {
      return { digest: body.digest || file.replace(/\.json$/, ''), sentAt: body.sentAt };
    }
  }
  return null;
}

function rotateIfLarge(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size <= 5 * 1024 * 1024) return;
    fs.renameSync(filePath, `${filePath}.1`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

function writeSnapshot(directory, key, record) {
  fs.mkdirSync(directory, { recursive: true });
  const statePath = path.join(directory, `${encodeURIComponent(key)}.json`);
  const pendingPath = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(pendingPath, `${JSON.stringify(record)}\n`);
  fs.renameSync(pendingPath, statePath);
}

function readSnapshot(directory, key) {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(directory, `${encodeURIComponent(key)}.json`), 'utf8'),
    );
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** Bounded request metadata beside the runner-owned transcript, for either transport. */
export function writePiReasoningReceipt(sessionPath, configuration) {
  if (!sessionPath || !configuration.effectiveReasoning) return;
  const file = `${sessionPath}.reasoning-request.json`;
  const pending = `${file}.${process.pid}.tmp`;
  const receipt = {
    sessionId: path.basename(sessionPath).replace(/\.jsonl?$/, ''),
    provider: configuration.provider,
    model: configuration.model,
    observedAt: new Date().toISOString(),
    reasoning: configuration.effectiveReasoning,
  };
  try {
    fs.writeFileSync(pending, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
    fs.renameSync(pending, file);
  } catch (error) {
    // A missing optional label receipt keeps the launch-effort fallback. It must not
    // abort the model request or replace the runner's own transcript/error handling.
    console.warn('[farmslot-pi] reasoning receipt unavailable; retaining the launch effort', error);
    return;
  }
}

function nonNegNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

const LOCAL_PROVIDER_NAMES = new Set(['ollama', 'lmstudio', 'omlx', 'local']);

function isLocalProviderName(provider, model) {
  const fromModel =
    typeof model === 'string' && model.includes('/') ? model.slice(0, model.indexOf('/')) : '';
  const candidate = String(provider || fromModel || '')
    .trim()
    .toLowerCase();
  return Boolean(
    candidate && (LOCAL_PROVIDER_NAMES.has(candidate) || candidate.startsWith('local')),
  );
}

/** Extract standardized live usage delta from a Pi assistant `message_end` payload. */
export function piMessageUsageDelta(message) {
  if (
    !message ||
    message.role !== 'assistant' ||
    !message.usage ||
    typeof message.usage !== 'object'
  ) {
    return null;
  }
  const usage = message.usage;
  const inputTokens = nonNegNumber(usage.input) ?? 0;
  const outputTokens = nonNegNumber(usage.output) ?? 0;
  const cacheReadTokens = nonNegNumber(usage.cacheRead) ?? 0;
  const cacheWriteTokens = nonNegNumber(usage.cacheWrite) ?? 0;
  const explicitTotal = nonNegNumber(usage.totalTokens);
  const totalTokens =
    explicitTotal ?? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const rawCostUsd = nonNegNumber(usage.cost?.total);
  const model =
    typeof message.model === 'string' && message.model.trim() ? message.model.trim() : null;
  const provider =
    typeof message.provider === 'string' && message.provider.trim()
      ? message.provider.trim()
      : null;
  const localFree = isLocalProviderName(provider, model);
  if (totalTokens <= 0 && (rawCostUsd === undefined || rawCostUsd <= 0)) return null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd: rawCostUsd !== undefined && (rawCostUsd > 0 || localFree) ? rawCostUsd : null,
    localFree,
    model,
  };
}

function accumulateHookLiveUsage(previous, delta, { runner, sessionId, observedAt }) {
  if (!delta) return previous && previous.final === false ? previous : undefined;
  const base =
    previous && previous.final === false && previous.available === true ? previous : undefined;
  const inputTokens = (base?.inputTokens ?? 0) + delta.inputTokens;
  const outputTokens = (base?.outputTokens ?? 0) + delta.outputTokens;
  const cacheReadTokens = (base?.cacheReadTokens ?? 0) + delta.cacheReadTokens;
  const cacheWriteTokens = (base?.cacheWriteTokens ?? 0) + delta.cacheWriteTokens;
  const totalTokens = (base?.totalTokens ?? 0) + delta.totalTokens;
  const turns = (base?.turns ?? 0) + 1;
  const prevCost = typeof base?.costUsd === 'number' ? base.costUsd : null;
  const hasReportedCost =
    (prevCost !== null && prevCost > 0) || (delta.costUsd !== null && delta.costUsd > 0);
  const localFree = Boolean(delta.localFree && !hasReportedCost);
  let costUsd = null;
  let costSource = 'unavailable';
  if (hasReportedCost) {
    costUsd = Number(((prevCost ?? 0) + (delta.costUsd ?? 0)).toFixed(10));
    costSource = 'reported';
  } else if (localFree) {
    costUsd = 0;
    costSource = 'local-free';
  }
  const sessionKey = sessionId ? JSON.stringify([runner, sessionId]) : JSON.stringify([runner]);
  return {
    sessionKey,
    runner,
    runnerSessionId: sessionId || null,
    model: delta.model ?? base?.model ?? null,
    final: false,
    available: true,
    ...(costUsd === null
      ? { unavailableReason: 'Model has no reported cost for live tokens' }
      : {}),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: null,
    totalTokens,
    turns,
    costUsd,
    costSource,
    observedAt: new Date(observedAt).toISOString(),
  };
}

/**
 * @param {{
 *   obsDir: string,
 *   event: string,
 *   sessionId?: string | null,
 *   transcriptPath?: string | null,
 *   promptText?: string | null,
 *   toolName?: string | null,
 *   cwd?: string | null,
 *   usageTokens?: number,
 *   liveUsageDelta?: ReturnType<typeof piMessageUsageDelta>,
 *   startupGraceMs?: number | null,
 *   env?: NodeJS.ProcessEnv,
 * }} params
 */
export function writePiHook(params) {
  const env = params.env ?? process.env;
  const obsDir = params.obsDir || env.FARMSLOT_OBS_DIR;
  if (!obsDir) throw new Error('FARMSLOT_OBS_DIR is required');
  fs.mkdirSync(obsDir, { recursive: true });
  const logPath = path.join(obsDir, 'hooks.jsonl');
  rotateIfLarge(logPath);
  const observedAt = Date.now();
  const event = params.event;
  let matchedDigest;
  let sentAt;
  if (event === 'UserPromptSubmit' && params.promptText) {
    const matched = matchSentinelForPrompt(path.join(obsDir, 'sent'), params.promptText);
    if (matched) {
      matchedDigest = matched.digest;
      sentAt = matched.sentAt;
    }
    // Argv prompts and operator corrections have no worker sentinel. Pi's input
    // event still supplies the exact text it accepted, scoped by pane and clock.
    matchedDigest ??= runnerPromptDigest(params.promptText);
  }
  const sessionId = params.sessionId || undefined;
  const previousSession = sessionId ? readSnapshot(path.join(obsDir, 'sessions'), sessionId) : null;
  const tmuxPane = env.TMUX_PANE || undefined;
  const previousPane = tmuxPane ? readSnapshot(path.join(obsDir, 'panes'), tmuxPane) : null;
  const startsTurn = event === 'UserPromptSubmit';
  const resetsTurn = event === 'SessionStart';
  const stopsTurn = event === 'Stop' || event === 'StopFailure';
  const turnStartedAt = startsTurn
    ? observedAt
    : resetsTurn
      ? undefined
      : previousSession?.turnStartedAt;
  const turnActive = startsTurn
    ? true
    : resetsTurn
      ? false
      : stopsTurn
        ? false
        : typeof previousSession?.turnActive === 'boolean'
          ? previousSession.turnActive
          : undefined;
  const lastToolProgressAt = deriveLastToolProgressAt(
    event,
    observedAt,
    previousSession?.lastToolProgressAt,
    startsTurn || resetsTurn,
  );
  const lastTokenProgressAt =
    startsTurn || resetsTurn || (Number.isFinite(params.usageTokens) && params.usageTokens > 0)
      ? observedAt
      : previousSession?.lastTokenProgressAt;
  const rootSessionId =
    event === 'SessionStart'
      ? sessionId
      : previousPane?.rootSessionId || previousPane?.session_id || sessionId;
  const runnerName = env.FARMSLOT_RUNNER || 'pi';
  const liveUsage = resetsTurn
    ? undefined
    : accumulateHookLiveUsage(previousSession?.liveUsage, params.liveUsageDelta, {
        runner: runnerName,
        sessionId,
        observedAt,
      });
  const record = {
    schemaVersion: 1,
    observedAt,
    timestamp: observedAt,
    hook_event_name: event,
    event,
    session_id: sessionId,
    transcript_path: params.transcriptPath || previousSession?.transcript_path || undefined,
    cwd: params.cwd || undefined,
    tool_name: params.toolName || undefined,
    tmuxPane,
    slotId: env.FARMSLOT_SLOT_ID || undefined,
    runner: runnerName,
    ...(liveUsage ? { liveUsage } : {}),
    ...(startsTurn
      ? { startupGraceMs: params.startupGraceMs }
      : resetsTurn
        ? {}
        : { startupGraceMs: previousSession?.startupGraceMs }),
    ...(event === 'StopFailure' && typeof params.failure === 'string' && params.failure
      ? {
          failure: params.failure,
          ...(piFailureKind(params.failure) ? { failureKind: 'transport' } : {}),
        }
      : {}),
    ...(typeof turnStartedAt === 'number' ? { turnStartedAt } : {}),
    ...(typeof turnActive === 'boolean' ? { turnActive } : {}),
    lastToolProgressAt,
    ...(typeof lastTokenProgressAt === 'number' ? { lastTokenProgressAt } : {}),
    ...(typeof rootSessionId === 'string' && rootSessionId ? { rootSessionId } : {}),
    ...(matchedDigest ? { runnerPromptDigest: matchedDigest } : {}),
    ...(sentAt ? { sentAt } : {}),
  };
  fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`);
  if (typeof record.session_id === 'string' && record.session_id) {
    writeSnapshot(path.join(obsDir, 'sessions'), record.session_id, record);
  }
  if (typeof record.tmuxPane === 'string' && record.tmuxPane) {
    writeSnapshot(path.join(obsDir, 'panes'), record.tmuxPane, record);
  }
  return record;
}

/** Native per-message usage grows the session counter; zero-usage errors do not. */
export function piMessageTokenUsage(message) {
  const tokens = message?.role === 'assistant' ? message.usage?.totalTokens : undefined;
  return Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
}

/**
 * Pi's own transport-failure wording (pi-ai `utils/retry.js`, the network, proxy, fetch and
 * socket entries): a model connection that failed or was torn down mid-request. Pi's request
 * deadline is not one; it stays a genuine failure.
 */
const PI_TRANSPORT_FAILURE =
  /network.?error|connection.?error|connection.?refused|connection.?lost|other side closed|fetch failed|request to \S+ failed, reason:|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNRESET|upstream.?connect|reset before headers|socket hang up|socket connection was closed|terminated|websocket.?closed|websocket.?error/i;

/** A failed turn's kind for the gateway: 'transport' when the connection dropped, else none. */
export function piFailureKind(failure) {
  return typeof failure === 'string' && PI_TRANSPORT_FAILURE.test(failure)
    ? 'transport'
    : undefined;
}

/** The last native assistant result owns this turn's error, never rendered text. */
export function piTurnFailure(messages) {
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message || message.role !== 'assistant') continue;
    return message.stopReason === 'error' && typeof message.errorMessage === 'string'
      ? message.errorMessage
      : null;
  }
  return null;
}
