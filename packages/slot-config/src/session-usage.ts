// session-usage.ts — Runner session token-usage extraction (TypeScript port of the
// Python heredoc embedded in scripts/session-usage.sh).
//
// Pure module: no gateway dependency, no shell-out, no module-load-time side
// effects on HOME. HOME is resolved at call time so tests can set process.env.HOME
// before invoking runSessionUsage and see the correct temp directory.

import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  open,
  readdir,
  readFile,
  realpath as fsRealpath,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { liteLlmEndpointId } from '@farmslot/agent-runtime/scripts/litellm-endpoint.cjs';
import {
  antigravityToolUsageStream,
  type ChecklistMark,
  CLAUDE_PRICING,
  countToolUsage,
  measureToolUsage,
  type NativeJournal,
  OPENAI_PRICING,
  openaiCostUsd,
  readNativeJournal,
  toolUsageAdapter,
  type ToolUsageStream,
} from '@farmslot/agent-runtime/tool-usage';
import { geminiReferenceCostUsd } from '@farmslot/protocol';

import {
  isLiteLlmPriceField,
  normalizeLiteLlmModelInfo,
  type PiModelCostMetadata,
  type PiModelCostRates,
} from './litellm-model-info.mjs';
export type { PiModelCostMetadata, PiModelCostRates } from './litellm-model-info.mjs';

export type SessionAction = 'snapshot' | 'report' | 'total';

export interface SessionUsageWindow {
  /** Inclusive boundary in the transcript clock, or lifecycle metadata until native resolution. */
  startedAt: string;
  completedAt?: string;
  /** Resolve these leases against the execution node journal before parsing transcripts. */
  nativeLeaseIds?: string[];
}

function usageTimestamp(record: Record<string, unknown>): number {
  const timestamp = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
  if (!Number.isFinite(timestamp))
    throw new Error('Run usage requires timestamped transcript usage records');
  return timestamp;
}

interface ParsedSessionUsageWindow {
  startedAt: number;
  completedAt?: number;
}

function inUsageWindow(timestamp: number, window: ParsedSessionUsageWindow): boolean {
  return (
    timestamp >= window.startedAt &&
    (window.completedAt === undefined || timestamp <= window.completedAt)
  );
}

// ─── Pricing tables ──────────────────────────────────────────────────────────

// ─── Internal totals shape ───────────────────────────────────────────────────

interface SessionTotals {
  input_tokens: number;
  output_tokens: number;
  cache_creation: number;
  cache_read: number;
  reasoning_output_tokens: number;
  turns: number;
  model: string;
  total_tokens: number;
  cost_usd: number | null;
  cost_reason?: string;
  provider_reported_cost_usd?: number;
}

function emptyTotals(): SessionTotals {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation: 0,
    cache_read: 0,
    reasoning_output_tokens: 0,
    turns: 0,
    model: 'unknown',
    total_tokens: 0,
    cost_usd: null,
  };
}

// ─── Snapshot persisted shape ─────────────────────────────────────────────────

interface SnapshotData {
  runner: string;
  session: string;
  path: string;
  totals: SessionTotals;
}

// ─── JSONL safe iteration ─────────────────────────────────────────────────────

// python urllib.parse.quote(value, safe='') — encodeURIComponent leaves
// !'()* unescaped; percent-encode them too so path keys match the files the
// runner wrote with python semantics.
function pythonQuote(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

async function* safeJsonLines(filePath: string): AsyncGenerator<Record<string, unknown>> {
  // Read failures propagate (a missing forced transcript must fail loudly, as
  // the python original did); only malformed individual lines are tolerated.
  const content = await readFile(filePath, 'utf-8');
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        yield obj as Record<string, unknown>;
      }
    } catch {
      // Runner transcript files may contain partial/truncated JSONL when the
      // process is still writing. Ignore malformed lines and use complete records.
    }
  }
}

// ─── Repo path matching helpers ───────────────────────────────────────────────

async function grokRepoKey(repoPath: string): Promise<string> {
  try {
    return await fsRealpath(repoPath);
  } catch {
    return path.resolve(repoPath);
  }
}

async function repoPathMatches(
  sessionPath: string | null | undefined,
  repoPath: string,
): Promise<boolean> {
  if (!sessionPath) return false;
  const repoKey = await grokRepoKey(repoPath);
  try {
    return (await fsRealpath(sessionPath)) === repoKey;
  } catch {
    return sessionPath === repoPath || sessionPath === repoKey;
  }
}

// ─── Claude session discovery ─────────────────────────────────────────────────

async function latestClaudeSession(
  home: string,
  repoPath: string,
  slotId: string,
): Promise<{ sessionFile: string; snapshotFile: string } | null> {
  const sessionDir = path.join(home, '.claude', 'projects', repoPath.replaceAll('/', '-'));
  let files: string[];
  try {
    files = await readdir(sessionDir);
  } catch {
    return null;
  }
  const jsonlFiles = files.filter((f) => f.endsWith('.jsonl'));
  if (!jsonlFiles.length) return null;

  const withMtime = await Promise.all(
    jsonlFiles.map(async (f) => {
      const fp = path.join(sessionDir, f);
      try {
        const s = await stat(fp);
        return { fp, mtime: s.mtimeMs };
      } catch {
        return { fp, mtime: 0 };
      }
    }),
  );
  withMtime.sort((a, b) => b.mtime - a.mtime);
  const sessionFile = withMtime[0].fp;
  const snapshotFile = path.join(sessionDir, `.usage-snapshot-${slotId}.json`);
  return { sessionFile, snapshotFile };
}

// ─── Codex session discovery ──────────────────────────────────────────────────

async function findJsonlRecursive(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const results: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry);
    try {
      const s = await stat(fullPath);
      if (s.isDirectory()) {
        results.push(...(await findJsonlRecursive(fullPath)));
      } else if (entry.endsWith('.jsonl')) {
        results.push(fullPath);
      }
    } catch {
      // Session discovery scans third-party runner state; IO failures on
      // individual entries are not Farmslot errors and must not abort the scan.
    }
  }
  return results;
}

async function latestCodexSession(
  home: string,
  repoPath: string,
  slotId: string,
): Promise<{ sessionFile: string; snapshotFile: string } | null> {
  const sessionsRoot = path.join(home, '.codex', 'sessions');
  const allJsonl = await findJsonlRecursive(sessionsRoot);
  const candidates: string[] = [];

  for (const filePath of allJsonl) {
    try {
      const content = await readFile(filePath, 'utf-8');
      const firstLine = content.split('\n').find((l) => l.trim());
      if (!firstLine) continue;
      const first = JSON.parse(firstLine) as Record<string, unknown>;
      if (first.type === 'session_meta') {
        const payload = (first.payload as Record<string, unknown>) ?? {};
        const cwd = payload.cwd as string | undefined;
        if (await repoPathMatches(cwd, repoPath)) {
          candidates.push(filePath);
        }
      }
    } catch {
      // Session discovery scans third-party runner state; unreadable or malformed
      // files are not Farmslot sessions and should not fail the whole status call.
    }
  }

  if (!candidates.length) return null;

  const withMtime = await Promise.all(
    candidates.map(async (fp) => {
      try {
        const s = await stat(fp);
        return { fp, mtime: s.mtimeMs };
      } catch {
        return { fp, mtime: 0 };
      }
    }),
  );
  withMtime.sort((a, b) => b.mtime - a.mtime);
  const sessionFile = withMtime[0].fp;
  const snapshotFile = path.join(path.dirname(sessionFile), `.usage-snapshot-${slotId}.json`);
  return { sessionFile, snapshotFile };
}

// ─── Grok session discovery ───────────────────────────────────────────────────

async function grokSessionsDirs(home: string, repoPath: string): Promise<string[]> {
  const repoKey = await grokRepoKey(repoPath);
  // pythonQuote matches Python's urllib.parse.quote(path, safe='') for
  // typical filesystem paths (same unreserved-character set on the common case).
  const keys = new Set([pythonQuote(repoPath), pythonQuote(repoKey)]);
  const dirs: string[] = [];
  for (const key of keys) {
    const candidate = path.join(home, '.grok', 'sessions', key);
    try {
      await stat(candidate);
      dirs.push(candidate);
    } catch {
      // Dir doesn't exist for this encoding key — no sessions to scan.
    }
  }
  return dirs;
}

async function latestGrokSession(
  home: string,
  repoPath: string,
  slotId: string,
): Promise<{ sessionFile: string; snapshotFile: string } | null> {
  const sessionsDirs = await grokSessionsDirs(home, repoPath);
  const candidates: string[] = [];
  const seen = new Set<string>();

  for (const sessionsDir of sessionsDirs) {
    let subdirs: string[];
    try {
      subdirs = await readdir(sessionsDir);
    } catch {
      continue;
    }
    for (const sub of subdirs) {
      const sessionDir = path.join(sessionsDir, sub);
      const summaryPath = path.join(sessionDir, 'summary.json');
      try {
        const summaryText = await readFile(summaryPath, 'utf-8');
        const summary = JSON.parse(summaryText) as Record<string, unknown>;
        const info = (summary.info as Record<string, unknown>) ?? {};
        const cwd = info.cwd as string | undefined;
        if (await repoPathMatches(cwd, repoPath)) {
          if (!seen.has(sessionDir)) {
            seen.add(sessionDir);
            candidates.push(sessionDir);
          }
        }
      } catch {
        // Grok may leave partial summary files while the TUI is writing; skip those.
      }
    }
  }

  if (!candidates.length) return null;

  const withMtime = await Promise.all(
    candidates.map(async (d) => {
      try {
        const s = await stat(d);
        return { d, mtime: s.mtimeMs };
      } catch {
        return { d, mtime: 0 };
      }
    }),
  );
  withMtime.sort((a, b) => b.mtime - a.mtime);
  const sessionDir = withMtime[0].d;
  const snapshotFile = path.join(sessionDir, `.usage-snapshot-${slotId}.json`);
  return { sessionFile: sessionDir, snapshotFile };
}

// ─── Runner auto-selection ────────────────────────────────────────────────────

interface ChosenSession {
  runner: string;
  sessionFile: string;
  snapshotFile: string;
}

type SessionFinder = (
  home: string,
  repoPath: string,
  slotId: string,
) => Promise<{ sessionFile: string; snapshotFile: string } | null>;

async function chooseSession(
  home: string,
  repoPath: string,
  slotId: string,
): Promise<ChosenSession> {
  const finders: Array<[string, SessionFinder]> = [
    ['claude', latestClaudeSession],
    ['codex', latestCodexSession],
    ['grok', latestGrokSession],
  ];

  const choices: Array<{
    runner: string;
    sessionFile: string;
    snapshotFile: string;
    mtime: number;
  }> = [];

  for (const [runner, finder] of finders) {
    const result = await finder(home, repoPath, slotId);
    if (!result) continue;
    try {
      const s = await stat(result.sessionFile);
      choices.push({ runner, ...result, mtime: s.mtimeMs });
    } catch {
      // A session that was discovered but is no longer stat-able is skipped;
      // the runner must have deleted it between discovery and ranking.
    }
  }

  if (!choices.length) {
    throw new Error(`ERROR: No Claude, Codex, or Grok session found for ${repoPath}`);
  }

  choices.sort((a, b) => b.mtime - a.mtime);
  const { runner, sessionFile, snapshotFile } = choices[0];
  return { runner, sessionFile, snapshotFile };
}

// ─── Claude summarizer ────────────────────────────────────────────────────────

async function summarizeClaude(
  filePath: string,
  window?: ParsedSessionUsageWindow,
): Promise<SessionTotals> {
  const totals = emptyTotals();
  let state = emptyIncrementalSessionUsageState();
  let cost: number | null = 0;
  let lastModel: string | undefined;
  let pending: ClaudeTokens | null = null;
  const seen = new Set<string>();
  for await (const obj of safeJsonLines(filePath)) {
    const message = obj.message;
    const messageModel =
      obj.type === 'assistant' &&
      message &&
      typeof message === 'object' &&
      'model' in message &&
      typeof message.model === 'string'
        ? message.model
        : undefined;
    if (window) {
      if (
        obj.type !== 'assistant' ||
        !object(message) ||
        !object(message.usage) ||
        !Object.keys(message.usage).length
      )
        continue;
      if (typeof message.id !== 'string')
        throw new Error('Run usage requires assistant message ids');
      if (seen.has(message.id)) continue;
      // Deduplicate before applying the window. A replayed old message is still old work.
      seen.add(message.id);
      if (!inUsageWindow(usageTimestamp(obj), window)) {
        // Earlier work is not this run's, but its model still prices a later model-less message.
        if (messageModel) lastModel = messageModel;
        continue;
      }
    }
    if (messageModel && totals.model === 'unknown') totals.model = messageModel;
    // A replayed record is not new work, and its model must not become the current model.
    const id = object(message) && typeof message.id === 'string' ? message.id : undefined;
    const replay = id !== undefined && (state.claudeMessageIds ?? []).includes(id);
    if (messageModel && !replay) {
      lastModel = messageModel;
      // Tokens recorded before any message named its model belong to the first model named.
      if (pending) {
        cost = addClaudeCost(cost, messageModel, pending);
        pending = null;
      }
    }
    const before = state;
    state = applyClaudeAssistantUsage(state, obj);
    // Price each counted message at its own model, so a session that switches models (a Haiku
    // sub-agent, an Opus fallback) is not billed entirely at its first model's rate. A message
    // without a model is priced at the most recent model named.
    if (state !== before) {
      const tokens: ClaudeTokens = {
        input: state.inputTokens - before.inputTokens,
        output: state.outputTokens - before.outputTokens,
        cacheWrite: state.cacheCreation - before.cacheCreation,
        cacheRead: state.cacheRead - before.cacheRead,
      };
      const model = messageModel ?? lastModel;
      if (model) cost = addClaudeCost(cost, model, tokens);
      else pending = addClaudeTokens(pending, tokens);
    }
  }
  totals.turns = state.turns;
  totals.input_tokens = state.inputTokens;
  totals.output_tokens = state.outputTokens;
  totals.cache_creation = state.cacheCreation;
  totals.cache_read = state.cacheRead;
  totals.total_tokens = state.totalTokens;
  // A message with tokens on a model without a listed price leaves the session unpriced; a session
  // with no tokens yet costs 0 when its model is priced, as before.
  const modelPriced = Object.keys(CLAUDE_PRICING).some(
    (k) => totals.model !== 'unknown' && totals.model.includes(k),
  );
  // Tokens from a session that never names its model have no price.
  if (pending && claudeTokenCount(pending) > 0) cost = null;
  if (cost !== null && (state.totalTokens > 0 || modelPriced)) totals.cost_usd = cost;
  return totals;
}

interface ClaudeTokens {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

function claudeTokenCount(tokens: ClaudeTokens): number {
  return tokens.input + tokens.output + tokens.cacheWrite + tokens.cacheRead;
}

function addClaudeTokens(sum: ClaudeTokens | null, tokens: ClaudeTokens): ClaudeTokens {
  return sum
    ? {
        input: sum.input + tokens.input,
        output: sum.output + tokens.output,
        cacheWrite: sum.cacheWrite + tokens.cacheWrite,
        cacheRead: sum.cacheRead + tokens.cacheRead,
      }
    : tokens;
}

/** Adds these tokens at the model's listed rate; tokens on an unlisted model leave no cost. */
function addClaudeCost(cost: number | null, model: string, tokens: ClaudeTokens): number | null {
  if (cost === null || claudeTokenCount(tokens) === 0) return cost;
  const prices = Object.entries(CLAUDE_PRICING).find(([k]) => model.includes(k))?.[1];
  if (!prices) return null;
  return (
    cost +
    (tokens.input * prices.input +
      tokens.output * prices.output +
      tokens.cacheWrite * prices.cache_write +
      tokens.cacheRead * prices.cache_read) /
      1_000_000
  );
}

// ─── Codex summarizer ─────────────────────────────────────────────────────────

function codexUsageTotal(usage: Record<string, unknown>): number {
  if (usage.total_tokens !== null && usage.total_tokens !== undefined) {
    return (usage.total_tokens as number) ?? 0;
  }
  // Codex/OpenAI usage details treat cached input as part of input_tokens and
  // reasoning output as part of output_tokens; do not double-count detail fields.
  return ((usage.input_tokens as number) ?? 0) + ((usage.output_tokens as number) ?? 0);
}

async function summarizeCodex(
  filePath: string,
  window?: ParsedSessionUsageWindow,
): Promise<SessionTotals> {
  const totals = emptyTotals();
  let latestUsage: Record<string, unknown> | null = null;
  let baseline: Record<string, unknown> | null = null;
  let previousCumulative: Record<string, unknown> | null = null;

  for await (const obj of safeJsonLines(filePath)) {
    const typ = obj.type as string;
    const payload = (obj.payload as Record<string, unknown>) ?? {};

    if (
      window?.completedAt !== undefined &&
      typ === 'turn_context' &&
      typeof obj.timestamp === 'string' &&
      Date.parse(obj.timestamp) > window.completedAt
    )
      continue;

    if (window && typ !== 'session_meta' && typ !== 'turn_context') {
      const isUsage =
        (typ === 'event_msg' && payload.type === 'token_count') ||
        (typ === 'turn.completed' && obj.usage);
      const isTurn =
        typ === 'response_item' && payload.type === 'message' && payload.role === 'assistant';
      if (!isUsage && !isTurn) continue;
      const info = object(payload.info) ? payload.info : {};
      // Rate-limit/cancellation notifications can legitimately contain no usage.
      if (
        isUsage &&
        typ === 'event_msg' &&
        info.total_token_usage == null &&
        info.last_token_usage == null
      )
        continue;
      const timestamp = usageTimestamp(obj);
      if (window.completedAt !== undefined && timestamp > window.completedAt) continue;
      if (isUsage) {
        const usage = info.total_token_usage ?? obj.usage;
        if (!object(usage)) throw new Error('Codex run usage requires cumulative token totals');
        if (
          previousCumulative &&
          [
            'input_tokens',
            'output_tokens',
            'cached_input_tokens',
            'reasoning_output_tokens',
            'total_tokens',
          ].some((key) => Number(usage[key] ?? 0) < Number(previousCumulative?.[key] ?? 0))
        )
          throw new Error('Codex cumulative usage reset within the transcript');
        previousCumulative = usage;
      }
      if (timestamp < window.startedAt) {
        const usage = info.total_token_usage ?? obj.usage;
        if (object(usage)) baseline = usage;
        continue;
      }
    }

    if (typ === 'session_meta') {
      const model =
        (payload.model as string | undefined) || (payload.model_slug as string | undefined);
      if (model) totals.model = model;
    } else if (typ === 'turn_context') {
      const model = payload.model as string | undefined;
      if (model) totals.model = model;
    } else if (
      typ === 'response_item' &&
      payload.type === 'message' &&
      payload.role === 'assistant'
    ) {
      totals.turns += 1;
    } else if (typ === 'turn.completed' && obj.usage) {
      latestUsage = (obj.usage as Record<string, unknown>) ?? latestUsage;
      totals.turns += 1;
    } else if (typ === 'event_msg' && payload.type === 'token_count') {
      const info = (payload.info as Record<string, unknown>) ?? {};
      const usage =
        (info.total_token_usage as Record<string, unknown> | undefined) ||
        (info.last_token_usage as Record<string, unknown> | undefined);
      if (usage) latestUsage = usage;
    }
  }

  if (window && !latestUsage) throw new Error('Codex run has no cumulative usage evidence');

  if (latestUsage) {
    totals.input_tokens = (latestUsage.input_tokens as number) ?? 0;
    totals.output_tokens = (latestUsage.output_tokens as number) ?? 0;
    totals.cache_read = (latestUsage.cached_input_tokens as number) ?? 0;
    totals.reasoning_output_tokens = (latestUsage.reasoning_output_tokens as number) ?? 0;
    totals.total_tokens = codexUsageTotal(latestUsage);
    if (window && baseline) {
      totals.input_tokens -= Number(baseline.input_tokens ?? 0);
      totals.output_tokens -= Number(baseline.output_tokens ?? 0);
      totals.cache_read -= Number(baseline.cached_input_tokens ?? 0);
      totals.reasoning_output_tokens -= Number(baseline.reasoning_output_tokens ?? 0);
      totals.total_tokens -= codexUsageTotal(baseline);
      if (
        [
          totals.input_tokens,
          totals.output_tokens,
          totals.cache_read,
          totals.reasoning_output_tokens,
          totals.total_tokens,
        ].some((value) => value < 0)
      )
        throw new Error('Codex cumulative usage reset within the run window');
    }
  }

  const prices = Object.entries(OPENAI_PRICING).find(
    ([k]) => totals.model !== 'unknown' && totals.model.startsWith(k),
  )?.[1];
  if (prices) {
    totals.cost_usd = openaiCostUsd(prices, {
      input: totals.input_tokens,
      cachedInput: totals.cache_read,
      output: totals.output_tokens,
    });
  }
  return totals;
}

// Native readers load this module directly with Node's type stripper.
const DAY_MS = 86_400_000;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Gateway rates are per token; accounting uses USD per million tokens. */
export function parseLiteLlmPrices(payload: unknown): Map<string, PiModelCostMetadata> {
  const prices = new Map<string, PiModelCostMetadata>();
  if (!object(payload) || !Array.isArray(payload.data)) return prices;
  for (const row of payload.data) {
    if (!object(row) || typeof row.model_name !== 'string' || !object(row.model_info)) continue;
    const cost = normalizeLiteLlmModelInfo(row.model_info);
    if (cost) prices.set(row.model_name, cost);
  }
  return prices;
}

interface LiteLlmPricingOptions {
  environment?: NodeJS.ProcessEnv;
  /** Environment used to locate Pi's models.json (defaults to `environment`). */
  piModelsEnvironment?: NodeJS.ProcessEnv;
  baseUrl?: string;
  apiKey?: string;
  cacheDir?: string;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /** Require a direct pricing response and isolate its cache from legacy lookups. */
  requireDirectResponse?: boolean;
  /** Allow falling back to Pi's models.json when LITELLM_URL/LITELLM_BASE_URL is unset. */
  allowPiModelsFallback?: boolean;
  /** Fine-grained opt-out when a launch/project explicitly unset LiteLLM URL variables. */
  allowPiModelsUrlFallback?: boolean;
  /** Fine-grained opt-out when a launch/project explicitly unset LITELLM_API_KEY. */
  allowPiModelsApiKeyFallback?: boolean;
}

interface ResolvedLiteLlmConfig {
  baseUrl?: string;
  apiKey?: string;
  fromPiModels?: boolean;
}

function stripJsonc(text: string): string {
  const withoutComments = text.replace(
    /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match[0] === '"' ? match : ''),
  );
  return withoutComments.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, closing?: string) =>
    closing === undefined ? match : closing,
  );
}

const ALLOWED_LITELLM_ENV_VAR = /^LITELLM_(?:[A-Z0-9_]+_)?(?:API_KEY|KEY|TOKEN)$/;

function resolvePiModelsApiKey(raw: unknown, environment: NodeJS.ProcessEnv): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('!')) return undefined;
  const braceMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
  if (braceMatch) {
    const name = braceMatch[1];
    return ALLOWED_LITELLM_ENV_VAR.test(name) ? environment[name]?.trim() || undefined : undefined;
  }
  if (trimmed.startsWith('$')) {
    const name = trimmed.slice(1);
    return ALLOWED_LITELLM_ENV_VAR.test(name) ? environment[name]?.trim() || undefined : undefined;
  }
  if (ALLOWED_LITELLM_ENV_VAR.test(trimmed)) return environment[trimmed]?.trim() || undefined;
  // Refuse unrelated ALL-CAPS env-var identifiers so they are neither expanded nor sent as literals.
  if (/^[A-Z][A-Z0-9_]*$/.test(trimmed)) return undefined;
  return trimmed;
}

async function readPiModelsLiteLlmConfig(
  modelsEnvironment: NodeJS.ProcessEnv,
  credentialEnvironment: NodeJS.ProcessEnv = modelsEnvironment,
): Promise<ResolvedLiteLlmConfig> {
  const configuredDir = modelsEnvironment.PI_CODING_AGENT_DIR?.trim();
  const home = modelsEnvironment.HOME?.trim();
  const agentDir = configuredDir
    ? configuredDir.replace(/^~(?=\/|$)/, home || os.homedir())
    : home
      ? path.join(home, '.pi', 'agent')
      : undefined;
  if (!agentDir) return {};
  const modelsPath = path.join(agentDir, 'models.json');
  let raw: string;
  try {
    raw = await readFile(modelsPath, 'utf8');
  } catch (error) {
    // Absent Pi configuration is expected on machines without a local models.json.
    if (object(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return {};
    // Unreadable models.json must not abort token accounting or discard verified quotes.
    const code = object(error) && typeof error.code === 'string' ? error.code : 'UNKNOWN';
    console.warn(`[session-usage] Unreadable Pi models.json at ${modelsPath} (${code})`);
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(raw));
  } catch {
    // Never log JSON.parse error.message, which can echo raw file excerpts containing literal keys.
    console.warn(`[session-usage] Ignoring malformed JSONC in Pi models.json at ${modelsPath}`);
    return {};
  }
  if (!object(parsed) || !object(parsed.providers) || !object(parsed.providers.litellm)) return {};
  const entry = parsed.providers.litellm;
  const rawUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() : '';
  const baseUrl =
    rawUrl && URL.canParse(rawUrl) && ['http:', 'https:'].includes(new URL(rawUrl).protocol)
      ? rawUrl.replace(/\/+$/, '')
      : undefined;
  const apiKey = resolvePiModelsApiKey(entry.apiKey, credentialEnvironment);
  return { baseUrl, apiKey, fromPiModels: true };
}

async function resolveLiteLlmConfig(
  environment: NodeJS.ProcessEnv,
  options: Pick<
    LiteLlmPricingOptions,
    | 'piModelsEnvironment'
    | 'baseUrl'
    | 'apiKey'
    | 'allowPiModelsFallback'
    | 'allowPiModelsUrlFallback'
    | 'allowPiModelsApiKeyFallback'
  > = {},
): Promise<ResolvedLiteLlmConfig> {
  const modelsEnv = options.piModelsEnvironment ?? environment;
  const envUrl = (environment.LITELLM_URL || environment.LITELLM_BASE_URL)?.trim();
  const envKey = environment.LITELLM_API_KEY?.trim();
  const explicitUrl = options.baseUrl?.trim();
  const explicitKey = options.apiKey?.trim();
  const configuredUrl = (explicitUrl || envUrl)?.replace(/\/+$/, '');
  const configuredKey = explicitKey || envKey;
  const urlDisabled =
    options.allowPiModelsFallback === false ||
    options.allowPiModelsUrlFallback === false ||
    environment.LITELLM_URL === '' ||
    environment.LITELLM_BASE_URL === '';
  const keyDisabled =
    options.allowPiModelsFallback === false ||
    options.allowPiModelsApiKeyFallback === false ||
    environment.LITELLM_API_KEY === '';

  // 1. Explicit/env supplies a complete bound pair.
  if (configuredUrl && configuredKey) {
    return { baseUrl: configuredUrl, apiKey: configuredKey, fromPiModels: false };
  }

  // 2. Explicit/env supplies a baseUrl without an apiKey: only accept a models.json key
  // when models.json declares the exact same canonical LiteLLM endpoint.
  if (configuredUrl) {
    if (keyDisabled) return { baseUrl: configuredUrl, apiKey: undefined, fromPiModels: false };
    const fallback = await readPiModelsLiteLlmConfig(modelsEnv, environment);
    const configuredEndpoint = liteLlmEndpointId(configuredUrl);
    const fallbackEndpoint = fallback.baseUrl ? liteLlmEndpointId(fallback.baseUrl) : undefined;
    const matchedKey =
      configuredEndpoint && fallbackEndpoint === configuredEndpoint ? fallback.apiKey : undefined;
    return { baseUrl: configuredUrl, apiKey: matchedKey, fromPiModels: false };
  }

  // 3. Explicit/env supplies no baseUrl: use models.json strictly as a bound pair (never
  // combining models.json's baseUrl with an unrelated environment LITELLM_API_KEY).
  if (urlDisabled) return { baseUrl: undefined, apiKey: undefined, fromPiModels: false };
  const fallback = await readPiModelsLiteLlmConfig(modelsEnv, environment);
  if (!fallback.baseUrl) return { baseUrl: undefined, apiKey: undefined, fromPiModels: false };
  return {
    baseUrl: fallback.baseUrl,
    apiKey: keyDisabled ? undefined : fallback.apiKey,
    fromPiModels: true,
  };
}

/** Resolve the LiteLLM base URL from environment, falling back to Pi's models.json when allowed. */
export async function resolveLiteLlmBaseUrl(
  environment: NodeJS.ProcessEnv = process.env,
  options: Pick<
    LiteLlmPricingOptions,
    'allowPiModelsFallback' | 'allowPiModelsUrlFallback' | 'allowPiModelsApiKeyFallback'
  > = {},
): Promise<string | undefined> {
  return (await resolveLiteLlmConfig(environment, options)).baseUrl;
}

async function fetchOrReadLiteLlmPrices(
  baseUrl: string,
  apiKey: string,
  environment: NodeJS.ProcessEnv,
  options: LiteLlmPricingOptions,
): Promise<Map<string, PiModelCostMetadata>> {
  const cacheDir =
    options.cacheDir ??
    environment.FARMSLOT_LITELLM_PRICING_CACHE_DIR ??
    path.join(os.homedir(), '.cache', 'farmslot', 'litellm-prices');
  const identity = createHash('sha256').update(`${baseUrl}\n${apiKey}`).digest('hex');
  const file = path.join(
    cacheDir,
    `${identity}${options.requireDirectResponse ? '-direct' : ''}.json`,
  );
  const now = (options.now ?? Date.now)();
  try {
    const cached: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (
      object(cached) &&
      typeof cached.fetchedAt === 'number' &&
      now >= cached.fetchedAt &&
      now - cached.fetchedAt < DAY_MS
    )
      return parseLiteLlmPrices(cached);
  } catch (error) {
    // Missing or damaged caches are rebuilt from the gateway. Other I/O errors are surfaced.
    if (!(error instanceof SyntaxError) && !(object(error) && error.code === 'ENOENT')) throw error;
  }
  let payload: unknown;
  try {
    const url = `${baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl}/v1`}/model/info`;
    const response = await (options.fetchImpl ?? fetch)(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
      ...(options.requireDirectResponse ? { redirect: 'error' } : {}),
    });
    if (
      !response.ok ||
      (options.requireDirectResponse &&
        (response.redirected || (response.url !== '' && response.url !== new URL(url).href)))
    )
      return new Map();
    payload = await response.json();
  } catch {
    // Network/JSON failures cannot justify a charge. Callers retain tokens with an unpriced reason.
    return new Map();
  }
  const prices = parseLiteLlmPrices(payload);
  if (!prices.size || !object(payload) || !Array.isArray(payload.data)) return prices;
  // Persist only names and prices, never gateway params, credentials or deployment metadata.
  const data = payload.data.filter(object).map((row) => ({
    model_name: row.model_name,
    model_info: object(row.model_info)
      ? Object.fromEntries(
          Object.entries(row.model_info).filter(([key]) => isLiteLlmPriceField(key)),
        )
      : {},
  }));
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ fetchedAt: now, data }), { mode: 0o600 });
  await rename(temporary, file);
  return prices;
}

/**
 * Resolve the bound LiteLLM endpoint and load its prices in one atomic config read.
 * Always enforces direct (non-redirected) pricing responses so redirected endpoints cannot
 * be labeled under the configured endpoint's digest.
 */
export async function loadLiteLlmRoutePrices(
  options: LiteLlmPricingOptions = {},
): Promise<LiteLlmRoutePrices | undefined> {
  const environment = options.environment ?? process.env;
  const { baseUrl, apiKey } = await resolveLiteLlmConfig(environment, options);
  if (!baseUrl || !apiKey) return undefined;
  const endpointId = liteLlmEndpointId(baseUrl);
  if (!endpointId) return undefined;
  const prices = await fetchOrReadLiteLlmPrices(baseUrl, apiKey, environment, {
    ...options,
    requireDirectResponse: true,
  });
  return prices.size ? { endpointId, prices } : undefined;
}

/** A failed refresh leaves work explicitly unpriced, rather than silently using expired prices. */
export async function loadLiteLlmPrices(
  options: LiteLlmPricingOptions = {},
): Promise<Map<string, PiModelCostMetadata>> {
  const environment = options.environment ?? process.env;
  const { baseUrl, apiKey } = await resolveLiteLlmConfig(environment, options);
  if (!baseUrl || !apiKey) return new Map();
  return fetchOrReadLiteLlmPrices(baseUrl, apiKey, environment, options);
}

type PiRequestCost = PiModelCostMetadata | null | 'legacy';

/**
 * Gateway LiteLLM prices bound to the endpoint they were loaded from. A Pi turn is quoted from them
 * only when the request entry it answers recorded that endpoint; any other turn keeps its tokens and
 * is unpriced unless its provider reported the charge.
 */
export interface LiteLlmRoutePrices {
  /** `liteLlmEndpointId` of the base URL the prices were loaded from. */
  endpointId: string;
  prices: ReadonlyMap<string, PiModelCostMetadata>;
}

const NO_ROUTE_PRICES: ReadonlyMap<string, PiModelCostMetadata> = new Map();

/** The request entry's provider, model and endpoint digest, keyed by the entry id. */
interface PiRequestRoute {
  provider: string;
  model: string;
  endpoint?: string;
}

function piNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function piPricingKey(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

function piCostRates(value: object): PiModelCostRates {
  return {
    input: piNumber('input' in value ? value.input : null),
    output: piNumber('output' in value ? value.output : null),
    cacheRead: piNumber('cacheRead' in value ? value.cacheRead : null),
    cacheWrite: piNumber('cacheWrite' in value ? value.cacheWrite : null),
    ...('cacheWrite1h' in value ? { cacheWrite1h: piNumber(value.cacheWrite1h) } : {}),
    ...('reasoningOutput' in value ? { reasoningOutput: piNumber(value.reasoningOutput) } : {}),
  };
}

function piRequestCost(
  record: Record<string, unknown>,
): { key: string; cost: PiRequestCost } | null {
  if (record.type !== 'custom' || record.customType !== 'farmslot-model-request') return null;
  const data = record.data;
  if (
    !data ||
    typeof data !== 'object' ||
    !('provider' in data) ||
    typeof data.provider !== 'string' ||
    !('model' in data) ||
    typeof data.model !== 'string'
  )
    return null;
  const key = piPricingKey(data.provider, data.model);
  // Earlier extension entries declared no prices: their SDK zero is not a quote.
  if (!('cost' in data)) return { key, cost: 'legacy' };
  const value = data.cost;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { key, cost: null };
  const cost: PiModelCostMetadata = piCostRates(value);
  if ('tiers' in value) {
    if (!Array.isArray(value.tiers)) return { key, cost: null };
    cost.tiers = [];
    for (const tier of value.tiers) {
      if (!tier || typeof tier !== 'object' || !('inputTokensAbove' in tier))
        return { key, cost: null };
      const threshold = piNumber(tier.inputTokensAbove);
      if (threshold === null) return { key, cost: null };
      cost.tiers.push({ ...piCostRates(tier), inputTokensAbove: threshold });
    }
  }
  return { key, cost };
}

function piAmountsMatch(a: number | null | undefined, b: number | null): boolean {
  return (
    a != null &&
    b !== null &&
    Math.abs(a - b) <= Number.EPSILON * 4 * Math.max(1, Math.abs(a), Math.abs(b))
  );
}

function piQuotedCost(
  cost: PiModelCostMetadata | null,
  tokens: { inputTokens: number; outputTokens: number; cacheCreation: number; cacheRead: number },
  longWrites: number,
): number | null {
  if (cost === null) return null;
  let rates: PiModelCostRates = cost;
  let threshold = -1;
  const input = tokens.inputTokens + tokens.cacheCreation + tokens.cacheRead;
  for (const tier of cost.tiers ?? []) {
    if (input > tier.inputTokensAbove && tier.inputTokensAbove > threshold) {
      rates = tier;
      threshold = tier.inputTokensAbove;
    }
  }
  // Pi's SDK total bills output at one rate, even when it reports reasoning tokens.
  if (
    tokens.outputTokens > 0 &&
    'reasoningOutput' in rates &&
    !piAmountsMatch(rates.reasoningOutput, rates.output)
  )
    return null;
  const shortWrites = tokens.cacheCreation - longWrites;
  if (longWrites < 0 || shortWrites < 0) return null;
  if (
    (tokens.inputTokens > 0 && rates.input === null) ||
    (tokens.outputTokens > 0 && rates.output === null) ||
    (tokens.cacheRead > 0 && rates.cacheRead === null) ||
    (shortWrites > 0 && rates.cacheWrite === null) ||
    (longWrites > 0 && rates.cacheWrite1h == null)
  )
    return null;
  const quoted =
    (tokens.inputTokens * (rates.input ?? 0) +
      tokens.outputTokens * (rates.output ?? 0) +
      tokens.cacheRead * (rates.cacheRead ?? 0) +
      shortWrites * (rates.cacheWrite ?? 0) +
      longWrites * (rates.cacheWrite1h ?? 0)) /
    1_000_000;
  return quoted;
}

export interface PiAssistantUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreation: number;
  cacheRead: number;
  totalTokens: number;
  costUsd: number | null;
  costReason?: string;
  providerReportedCostUsd?: number;
  model: string | null;
}

/** Pi token categories are disjoint; LiteLLM costs can be quoted from gateway prices. */
export function readPiAssistantUsage(
  record: Record<string, unknown>,
  prices?: ReadonlyMap<string, PiRequestCost>,
  gatewayPrices?: ReadonlyMap<string, PiModelCostMetadata>,
): PiAssistantUsage | null {
  const message = record.message;
  if (record.type !== 'message' || !message || typeof message !== 'object') return null;
  if (!('role' in message) || message.role !== 'assistant' || !('usage' in message)) return null;
  const usage = message.usage;
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = piNumber('input' in usage ? usage.input : null) ?? 0;
  const outputTokens = piNumber('output' in usage ? usage.output : null) ?? 0;
  const cacheCreation = piNumber('cacheWrite' in usage ? usage.cacheWrite : null) ?? 0;
  const cacheRead = piNumber('cacheRead' in usage ? usage.cacheRead : null) ?? 0;
  const model = 'model' in message && typeof message.model === 'string' ? message.model : null;
  const provider =
    'provider' in message && typeof message.provider === 'string' ? message.provider : null;
  const pricing = provider && model ? prices?.get(piPricingKey(provider, model)) : undefined;
  const cost = 'cost' in usage ? usage.cost : null;
  let costUsd = cost && typeof cost === 'object' && 'total' in cost ? piNumber(cost.total) : null;
  const providerCharge =
    cost &&
    typeof cost === 'object' &&
    'totalFromProvider' in cost &&
    cost.totalFromProvider === true;
  const noUsage = inputTokens + outputTokens + cacheCreation + cacheRead === 0;
  // A request that failed before any response (an HTTP error such as a 520, no content streamed)
  // billed nothing: it is a zero-cost turn, not an unpriced one that voids the session's cost.
  if (
    !providerCharge &&
    noUsage &&
    // Local providers stay unpriced (below), so this zero is never their cost.
    !(provider && ['ollama', 'sparks', 'localsparks', 'lmstudio'].includes(provider)) &&
    'stopReason' in message &&
    message.stopReason === 'error' &&
    'content' in message &&
    Array.isArray(message.content) &&
    message.content.length === 0
  )
    return {
      inputTokens,
      outputTokens,
      cacheCreation,
      cacheRead,
      totalTokens: 0,
      costUsd: 0,
      model,
    };
  // Pi initializes this counter to zero even when a stream supplies no usage.
  if (!providerCharge && costUsd === 0 && noUsage) costUsd = null;
  if (!providerCharge && pricing !== undefined) {
    if (
      pricing === 'legacy'
        ? costUsd === 0
        : !piAmountsMatch(
            costUsd,
            piQuotedCost(
              pricing,
              { inputTokens, outputTokens, cacheCreation, cacheRead },
              piNumber('cacheWrite1h' in usage ? usage.cacheWrite1h : null) ?? 0,
            ),
          )
    )
      costUsd = null;
  }
  const verifiedRequestQuote =
    !providerCharge && pricing !== undefined && pricing !== null && pricing !== 'legacy'
      ? costUsd
      : null;
  if (
    provider === 'litellm' &&
    gatewayPrices === undefined &&
    pricing === undefined &&
    !providerCharge
  )
    costUsd = null;
  if (provider === 'litellm' && gatewayPrices !== undefined && !providerCharge) {
    const quoted =
      inputTokens + outputTokens + cacheCreation + cacheRead > 0
        ? piQuotedCost(
            gatewayPrices.get(model ?? '') ?? null,
            { inputTokens, outputTokens, cacheCreation, cacheRead },
            piNumber('cacheWrite1h' in usage ? usage.cacheWrite1h : null) ?? 0,
          )
        : null;
    // Keep a verified farmslot-model-request quote when a non-empty gateway table omits the model
    // or a used token category; an empty Map (strict unrouted remote tmux) still forces unpriced.
    costUsd =
      quoted ??
      (gatewayPrices.size > 0 && verifiedRequestQuote !== null ? verifiedRequestQuote : null);
  }
  if (
    provider &&
    ['ollama', 'sparks', 'localsparks', 'lmstudio'].includes(provider) &&
    !providerCharge
  )
    costUsd = null;
  return {
    inputTokens,
    outputTokens,
    cacheCreation,
    cacheRead,
    ...(costUsd === null
      ? {
          costReason:
            provider && ['ollama', 'sparks', 'localsparks', 'lmstudio'].includes(provider)
              ? 'local, unpriced'
              : 'No verified model price for all used token categories',
        }
      : {}),
    totalTokens: inputTokens + outputTokens + cacheCreation + cacheRead,
    costUsd,
    ...(providerCharge && costUsd !== null ? { providerReportedCostUsd: costUsd } : {}),
    model,
  };
}

/**
 * The gateway prices for one Pi turn under route binding: the route's prices when the request entry
 * the turn answers (its parent) recorded the route's endpoint for the same provider and model.
 */
function piRoutePrices(
  record: Record<string, unknown>,
  routes: ReadonlyMap<string, PiRequestRoute>,
  route: LiteLlmRoutePrices,
): ReadonlyMap<string, PiModelCostMetadata> {
  const message = record.message;
  const request = typeof record.parentId === 'string' ? routes.get(record.parentId) : undefined;
  return request?.endpoint === route.endpointId &&
    object(message) &&
    ['stop', 'length', 'toolUse'].includes(String(message.stopReason)) &&
    message.provider === request.provider &&
    message.model === request.model
    ? route.prices
    : NO_ROUTE_PRICES;
}

async function summarizePi(
  filePath: string,
  environment: NodeJS.ProcessEnv,
  liteLlmPrices?: ReadonlyMap<string, PiModelCostMetadata>,
  window?: ParsedSessionUsageWindow,
  liteLlmRoute?: LiteLlmRoutePrices,
  expectedEndpointId?: string,
  captureToolStream = false,
): Promise<{ totals: SessionTotals; toolStream?: ToolUsageStream }> {
  const totals = emptyTotals();
  let cost = 0;
  let completeCost = true;
  const prices = new Map<string, PiRequestCost>();
  let gatewayPrices = liteLlmPrices;
  let gatewayEndpointId = expectedEndpointId;
  let requireRequestEndpoint = false;
  let triedGatewayPrices = false;
  const routes = new Map<string, PiRequestRoute>();
  const seen = new Set<string>();
  const piParser = captureToolStream ? toolUsageAdapter('pi')?.parser?.() : undefined;
  for await (const record of safeJsonLines(filePath)) {
    const quote = piRequestCost(record);
    if (quote) {
      prices.set(quote.key, quote.cost);
      const data = record.data;
      if (typeof record.id === 'string' && object(data))
        routes.set(record.id, {
          provider: String(data.provider),
          model: String(data.model),
          ...(typeof data.endpoint === 'string' ? { endpoint: data.endpoint } : {}),
        });
      continue;
    }
    const message = record.message;
    if (
      !liteLlmRoute &&
      !triedGatewayPrices &&
      gatewayPrices === undefined &&
      message &&
      typeof message === 'object' &&
      'provider' in message &&
      message.provider === 'litellm'
    ) {
      triedGatewayPrices = true;
      const resolved = await resolveLiteLlmConfig(environment);
      if (resolved.baseUrl && resolved.apiKey) {
        const endpointId = liteLlmEndpointId(resolved.baseUrl);
        if (resolved.fromPiModels) {
          const loaded = endpointId
            ? await fetchOrReadLiteLlmPrices(resolved.baseUrl, resolved.apiKey, environment, {
                requireDirectResponse: true,
              })
            : new Map<string, PiModelCostMetadata>();
          if (loaded.size > 0 && endpointId) {
            gatewayPrices = loaded;
            gatewayEndpointId = endpointId;
            // Ambient models.json fallback inside summarizePi requires recorded endpoint evidence
            // so historical turns without an endpoint are never retroactively priced by it.
            requireRequestEndpoint = true;
          }
        } else {
          const loaded = await fetchOrReadLiteLlmPrices(
            resolved.baseUrl,
            resolved.apiKey,
            environment,
            {},
          );
          if (loaded.size > 0) {
            gatewayPrices = loaded;
            gatewayEndpointId = endpointId;
          }
        }
      }
    }
    let turnGatewayPrices: ReadonlyMap<string, PiModelCostMetadata> | undefined;
    if (liteLlmRoute) {
      turnGatewayPrices = piRoutePrices(record, routes, liteLlmRoute);
    } else if (gatewayPrices && gatewayEndpointId) {
      const parentRoute =
        typeof record.parentId === 'string' ? routes.get(record.parentId) : undefined;
      if (parentRoute?.endpoint) {
        const matchesEndpoint =
          parentRoute.endpoint === gatewayEndpointId &&
          object(message) &&
          message.provider === parentRoute.provider &&
          message.model === parentRoute.model;
        // Rates loaded for endpoint B never overwrite a verified quote or misprice a turn
        // recorded from endpoint A, regardless of whether rates came from env or models.json.
        turnGatewayPrices = matchesEndpoint ? gatewayPrices : undefined;
      } else {
        turnGatewayPrices = requireRequestEndpoint ? undefined : gatewayPrices;
      }
    } else {
      turnGatewayPrices = gatewayPrices;
    }
    const usage = readPiAssistantUsage(record, prices, turnGatewayPrices);
    if (piParser) {
      if (usage && object(message) && object(message.usage)) {
        // Feed the exact verified/priced turn cost (or null when unpriced) into checklist breakdown.
        piParser.push({
          ...record,
          message: {
            ...message,
            usage: {
              ...message.usage,
              cost: { total: usage.costUsd },
            },
          },
        });
      } else {
        piParser.push(record);
      }
    }
    if (!usage) continue;
    if (window) {
      if (typeof record.id !== 'string') throw new Error('Run usage requires Pi entry ids');
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      if (!inUsageWindow(usageTimestamp(record), window)) continue;
    }
    totals.turns += 1;
    totals.input_tokens += usage.inputTokens;
    totals.output_tokens += usage.outputTokens;
    totals.cache_creation += usage.cacheCreation;
    totals.cache_read += usage.cacheRead;
    totals.total_tokens += usage.totalTokens;
    if (usage.model) totals.model = usage.model;
    if (
      !window &&
      (liteLlmRoute || liteLlmPrices?.size === 0) &&
      usage.providerReportedCostUsd !== undefined
    )
      totals.provider_reported_cost_usd =
        (totals.provider_reported_cost_usd ?? 0) + usage.providerReportedCostUsd;
    if (usage.costUsd === null) {
      completeCost = false;
      totals.cost_reason = usage.costReason;
    } else cost += usage.costUsd;
  }
  if (totals.turns === 0 && !window)
    throw new Error('ERROR: Pi transcript contains no assistant usage');
  totals.cost_usd = completeCost ? cost : null;
  return { totals, ...(piParser ? { toolStream: piParser.stream() } : {}) };
}

// ─── Grok summarizer ──────────────────────────────────────────────────────────

async function summarizeGrok(sessionPath: string, home: string): Promise<SessionTotals> {
  // sessionPath may be a directory (auto-discovered) or a file inside a session dir.
  let isDir = false;
  try {
    isDir = (await stat(sessionPath)).isDirectory();
  } catch {
    // Fall through — treat as file path; parent-dir will be used below.
  }
  const sessionDir = isDir ? sessionPath : path.dirname(sessionPath);
  const summaryPath = path.join(sessionDir, 'summary.json');

  let summaryText: string;
  try {
    summaryText = await readFile(summaryPath, 'utf-8');
  } catch {
    throw new Error(`ERROR: Grok session summary not found at ${summaryPath}`);
  }
  const summary = JSON.parse(summaryText) as Record<string, unknown>;
  const info = (summary.info as Record<string, unknown>) ?? {};
  const sessionId = (info.id as string | undefined) ?? path.basename(sessionDir);

  const totals = emptyTotals();
  totals.model = (summary.current_model_id as string | undefined) ?? 'unknown';

  const logsPath = path.join(home, '.grok', 'logs', 'unified.jsonl');
  let logsContent: string;
  try {
    logsContent = await readFile(logsPath, 'utf-8');
  } catch {
    throw new Error(`ERROR: Grok unified log not found at ${logsPath}`);
  }

  for (const line of logsContent.split('\n')) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj.sid !== sessionId || obj.msg !== 'shell.turn.inference_done') continue;
    const ctx = (obj.ctx as Record<string, unknown>) ?? {};
    totals.turns += 1;
    totals.input_tokens += (ctx.prompt_tokens as number) ?? 0;
    totals.output_tokens += (ctx.completion_tokens as number) ?? 0;
    totals.cache_read += (ctx.cached_prompt_tokens as number) ?? 0;
    totals.reasoning_output_tokens += (ctx.reasoning_tokens as number) ?? 0;
  }

  if (totals.turns === 0) {
    throw new Error(`ERROR: No Grok inference usage found for session ${sessionId}`);
  }

  // Grok reports cached_prompt_tokens/reasoning_tokens as detail fields inside
  // prompt_tokens/completion_tokens, so total is prompt + completion only.
  totals.total_tokens = totals.input_tokens + totals.output_tokens;
  return totals;
}

// ─── Cursor summarizer ────────────────────────────────────────────────────────

async function summarizeCursor(filePath: string): Promise<SessionTotals> {
  let content: string;
  try {
    content = await readFile(filePath, 'utf-8');
  } catch (exc) {
    throw new Error(
      `ERROR: Cursor usage requires headless --output-format json stdout: ${(exc as Error).message}`,
    );
  }
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(content) as Record<string, unknown>;
  } catch (exc) {
    throw new Error(
      `ERROR: Cursor usage requires headless --output-format json stdout: ${(exc as Error).message}`,
    );
  }
  const usage = (obj.usage as Record<string, unknown>) ?? {};
  if (!Object.keys(usage).length) {
    throw new Error(
      'ERROR: Cursor transcript does not contain token usage; capture --output-format json stdout',
    );
  }
  const totals = emptyTotals();
  totals.model = (obj.model as string | undefined) ?? 'unknown';
  totals.turns = 1;
  totals.input_tokens = (usage.inputTokens as number) ?? 0;
  totals.output_tokens = (usage.outputTokens as number) ?? 0;
  totals.cache_read = (usage.cacheReadTokens as number) ?? 0;
  totals.cache_creation = (usage.cacheWriteTokens as number) ?? 0;
  totals.total_tokens =
    (usage.totalTokens as number | undefined) ?? totals.input_tokens + totals.output_tokens;
  return totals;
}

// ─── Antigravity summarizer ───────────────────────────────────────────────────

/**
 * Antigravity's native journal records each turn's ACP usage on `turn.completed`: uncached input,
 * output with thought tokens inside it, cache reads beside input, cache writes (unverified, so
 * unpriced) and the total of input, output and cache reads.
 * A run window counts the turns that completed inside it.
 */
async function summarizeAntigravity(
  filePath: string,
  window?: ParsedSessionUsageWindow,
): Promise<SessionTotals> {
  return summarizeAntigravityJournal(await readNativeJournal(filePath), window);
}

function summarizeAntigravityJournal(
  journal: NativeJournal,
  window?: ParsedSessionUsageWindow,
): SessionTotals {
  if (journal.conversations.length > 1)
    throw new Error('Antigravity journal binds more than one conversation');
  const totals = emptyTotals();
  if (journal.model) totals.model = journal.model;
  let cost: number | null = 0;
  let unpriced: string | undefined;
  let unreported = 0;
  for (const turn of journal.turns) {
    if (window) {
      const at = turn.at ? Date.parse(turn.at) : NaN;
      if (!Number.isFinite(at)) throw new Error('Run usage requires timestamped journal turns');
      if (!inUsageWindow(at, window)) continue;
    }
    totals.turns += 1;
    // The model in force for this run's turns, not one confirmed after the window.
    if (turn.model) totals.model = turn.model;
    const tokens = turn.tokens;
    if (!tokens) {
      unreported += 1;
      continue;
    }
    totals.input_tokens += tokens.inputTokens;
    totals.output_tokens += tokens.outputTokens;
    totals.cache_read += tokens.cachedReadTokens ?? 0;
    totals.cache_creation += tokens.cachedWriteTokens ?? 0;
    totals.reasoning_output_tokens += tokens.thoughtTokens ?? 0;
    totals.total_tokens += tokens.totalTokens;
    const turnCost =
      turn.model && turn.at ? geminiReferenceCostUsd(turn.model, tokens, turn.at) : null;
    if (turnCost !== null) cost = cost === null ? null : cost + turnCost;
    else if (tokens.totalTokens > 0) {
      cost = null;
      unpriced =
        (tokens.cachedWriteTokens ?? 0) > 0
          ? 'Antigravity cache-write token semantics are unverified'
          : `No reference API price for model ${turn.model ?? 'unknown'}`;
    }
  }
  if (totals.turns > 0 && unreported === totals.turns)
    throw new Error('ERROR: Antigravity journal records no turn usage');
  totals.cost_usd = unreported ? null : cost;
  if (totals.cost_usd === null)
    totals.cost_reason = unreported
      ? `${unreported} of ${totals.turns} turns reported no token usage`
      : unpriced;
  return totals;
}

// ─── Runner dispatch ──────────────────────────────────────────────────────────

function parseUsageWindow(window: SessionUsageWindow): ParsedSessionUsageWindow {
  return {
    startedAt: Date.parse(window.startedAt),
    completedAt: window.completedAt === undefined ? undefined : Date.parse(window.completedAt),
  };
}

async function summarize(
  runner: string,
  sessionPath: string,
  home: string,
  environment: NodeJS.ProcessEnv,
  liteLlmPrices?: ReadonlyMap<string, PiModelCostMetadata>,
  window?: SessionUsageWindow,
  liteLlmRoute?: LiteLlmRoutePrices,
  liteLlmEndpointId?: string,
): Promise<SessionTotals> {
  const parsed = window && parseUsageWindow(window);
  if (runner === 'claude') return summarizeClaude(sessionPath, parsed);
  if (runner === 'codex') return summarizeCodex(sessionPath, parsed);
  if (runner === 'pi')
    return (
      await summarizePi(
        sessionPath,
        environment,
        liteLlmPrices,
        parsed,
        liteLlmRoute,
        liteLlmEndpointId,
      )
    ).totals;
  if (runner === 'antigravity') return summarizeAntigravity(sessionPath, parsed);
  if (window) throw new Error('Runner has no run-window accounting provider');
  if (runner === 'grok') return summarizeGrok(sessionPath, home);
  if (runner === 'cursor') return summarizeCursor(sessionPath);
  throw new Error(`ERROR: Unsupported runner for usage extraction: ${runner}`);
}

// ─── Session metadata helpers ─────────────────────────────────────────────────

async function sessionName(sessionPath: string): Promise<string> {
  try {
    const s = await stat(sessionPath);
    return s.isDirectory()
      ? path.basename(sessionPath)
      : path.basename(sessionPath, path.extname(sessionPath));
  } catch {
    return path.basename(sessionPath);
  }
}

async function sessionLineCount(sessionPath: string): Promise<number> {
  try {
    const s = await stat(sessionPath);
    if (s.isFile()) {
      const content = await readFile(sessionPath, 'utf-8');
      return content.split('\n').filter((line) => line.length > 0).length;
    }
    // Directory: count lines across all contained JSONL files.
    let total = 0;
    const entries = await readdir(sessionPath);
    for (const entry of entries) {
      if (!entry.endsWith('.jsonl')) continue;
      try {
        const content = await readFile(path.join(sessionPath, entry), 'utf-8');
        total += content.split('\n').filter((line) => line.length > 0).length;
      } catch {
        // Unreadable file — skip without aborting the count.
      }
    }
    return total;
  } catch {
    return 0;
  }
}

// ─── Output formatting ────────────────────────────────────────────────────────

function formatTotals(totals: SessionTotals): string[] {
  const lines = [
    `turns=${totals.turns}`,
    `model=${totals.model}`,
    `input_tokens=${totals.input_tokens}`,
    `output_tokens=${totals.output_tokens}`,
    `cache_creation=${totals.cache_creation}`,
    `cache_read=${totals.cache_read}`,
    `reasoning_output_tokens=${totals.reasoning_output_tokens}`,
    `total_tokens=${totals.total_tokens}`,
  ];
  if (totals.cost_usd !== null) {
    lines.push(`cost_usd=${totals.cost_usd.toFixed(10)}`);
  }
  if (totals.provider_reported_cost_usd !== undefined)
    lines.push(`provider_reported_cost_usd=${totals.provider_reported_cost_usd.toFixed(10)}`);
  if (totals.cost_reason) lines.push(`cost_reason=${totals.cost_reason}`);
  return lines;
}

// ─── Incremental sample (poll-time budget / soft ceilings) ───────────────────

/**
 * Durable append-only sample state for poll-time turn/token soft budgets.
 * Offset is the next byte to read; incomplete trailing JSONL is never advanced past.
 */
/** Max new transcript bytes processed per incremental sample (bounds memory). */
export const INCREMENTAL_SESSION_USAGE_MAX_BYTES_PER_SAMPLE = 1024 * 1024;

/**
 * Widened one-shot read for a record that does not fit the normal window.
 *
 * A skipped record's usage goes uncounted, and a long assistant message carrying the
 * turn that crosses a ceiling can exceed 1MiB. Retry once at this size before giving
 * up, so only genuinely pathological records (huge tool output, which carries no
 * usage) are skipped.
 */
export const INCREMENTAL_SESSION_USAGE_MAX_OVERSIZED_BYTES = 16 * 1024 * 1024;

/** True when the buffer holds no complete record boundary. */
export function bufferHasNoRecordBoundary(buf: Buffer): boolean {
  return buf.lastIndexOf(0x0a) < 0;
}

export type IncrementalSessionUsageState = {
  path: string | null;
  size: number;
  mtimeMs: number;
  /** Byte offset of the first unconsumed byte (after last complete newline). */
  offset: number;
  turns: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreation: number;
  cacheRead: number;
  /** Claude repeats one message's usage on each content block, including across reads. */
  claudeMessageIds?: string[];
  sampledAt?: string;
  unavailableReason?: string;
  /** Persistent fail-closed reason when transcript accounting lost integrity. */
  integrityFailureReason?: string;
  /** True once counting has been deliberately anchored (a warm-handoff pin). */
  baselineCaptured?: boolean;
  /** True while advancing past a record larger than the bounded read window. */
  skippingOversizedRecord?: boolean;
  /** Count of records skipped for exceeding the window (their usage is uncounted). */
  skippedOversizedRecords?: number;
  /**
   * Last session-total reading, for runners that restate totals instead of reporting
   * per-record usage (codex). Zeros mean "counting from the start of the transcript";
   * absent means the counters were started at a byte offset mid-transcript, so the next
   * reading establishes the reference instead of being counted.
   */
  lastCumulative?: { input: number; output: number; cacheRead: number; total: number };
  /**
   * Discard the next complete record. Set when counting starts at a pin that had
   * trailing partial bytes: those bytes are the previous writer's record, and it
   * completes after the pin, so parsing it would charge that writer's work here.
   */
  discardNextRecord?: boolean;
  /**
   * Filesystem identity of the transcript being counted.
   *
   * Path equality is not identity: a transcript replaced in place keeps its path, and if
   * the replacement grows past the old offset every other continuity check passes while
   * sampling resumes mid-file against another session's counters.
   */
  fileId?: string;
};

/** Count Claude's per-message usage once, even when its blocks arrive in separate windows. */
export function applyClaudeAssistantUsage(
  state: IncrementalSessionUsageState,
  record: Record<string, unknown>,
): IncrementalSessionUsageState {
  const message = record.message;
  if (record.type !== 'assistant' || !message || typeof message !== 'object') return state;
  const usage = 'usage' in message ? message.usage : null;
  if (!usage || typeof usage !== 'object' || !Object.keys(usage).length) return state;
  const id = 'id' in message && typeof message.id === 'string' ? message.id : undefined;
  if (id && state.claudeMessageIds?.includes(id)) return state;
  const number = (key: string) => {
    const value = key in usage ? Reflect.get(usage, key) : null;
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  const next = {
    ...state,
    turns: state.turns + 1,
    inputTokens: state.inputTokens + number('input_tokens'),
    outputTokens: state.outputTokens + number('output_tokens'),
    cacheCreation: state.cacheCreation + number('cache_creation_input_tokens'),
    cacheRead: state.cacheRead + number('cache_read_input_tokens'),
    ...(id ? { claudeMessageIds: [...(state.claudeMessageIds ?? []), id] } : {}),
  };
  next.totalTokens = next.inputTokens + next.outputTokens + next.cacheCreation + next.cacheRead;
  return next;
}

export type IncrementalSessionUsageResult = {
  turns: number | null;
  totalTokens: number | null;
  availability: 'available' | 'unavailable' | 'cached';
  unavailableReason?: string;
  nextState: IncrementalSessionUsageState;
};

export function emptyIncrementalSessionUsageState(): IncrementalSessionUsageState {
  return {
    path: null,
    size: 0,
    mtimeMs: 0,
    offset: 0,
    turns: 0,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreation: 0,
    cacheRead: 0,
    // Reading from byte 0: the first session-total reading is counted in full.
    lastCumulative: { input: 0, output: 0, cacheRead: 0, total: 0 },
  };
}

/**
 * State for counters started at a byte offset mid-transcript. Everything already
 * written belongs to whoever wrote it, so the first session-total reading after the
 * offset only establishes the reference.
 */
export function pinnedIncrementalSessionUsageState(): IncrementalSessionUsageState {
  return { ...emptyIncrementalSessionUsageState(), lastCumulative: undefined };
}

/**
 * Apply one window of newly read transcript bytes to incremental state.
 * Only complete newline-terminated JSONL records advance the durable offset.
 * Incomplete trailing bytes leave the offset at the incomplete record.
 * If a single record exceeds the max window (no newline in a full window),
 * the window is skipped so sampling always makes forward progress.
 */
export function advanceIncrementalFromBytes(
  prior: IncrementalSessionUsageState,
  buf: Buffer,
  applyRecord: (
    state: IncrementalSessionUsageState,
    record: Record<string, unknown>,
  ) => IncrementalSessionUsageState,
  meta: {
    startOffset: number;
    fileSize: number;
    mtimeMs: number;
    filePath: string;
    maxWindow: number;
  },
): IncrementalSessionUsageState {
  let state: IncrementalSessionUsageState = {
    ...prior,
    path: meta.filePath,
    size: meta.fileSize,
    mtimeMs: meta.mtimeMs,
    unavailableReason: prior.integrityFailureReason,
  };
  let lastNl = -1;
  for (let i = buf.length - 1; i >= 0; i--) {
    if (buf[i] === 0x0a) {
      lastNl = i;
      break;
    }
  }

  if (lastNl < 0) {
    // No complete line in this window.
    if (state.skippingOversizedRecord || buf.length >= meta.maxWindow) {
      // A complete record cannot fit in the bounded window (large tool output is
      // routine in codex/claude transcripts). Advance past it and keep counting the
      // rest of the transcript: the skipped record is undercounted, which is a far
      // smaller failure than permanently disabling budget accounting for the run.
      if (!state.skippingOversizedRecord) {
        state.skippedOversizedRecords = (state.skippedOversizedRecords ?? 0) + 1;
      }
      state.offset = meta.startOffset + buf.length;
      state.skippingOversizedRecord = true;
      // The oversized record IS the one marked for discard, and skipping it satisfies
      // that. Leaving the flag set would discard the next record too.
      state.discardNextRecord = false;
      console.warn(
        `[session-usage] skipping a record larger than ${meta.maxWindow} bytes in ${meta.filePath}; its usage is not counted`,
      );
      state.unavailableReason = 'session transcript record exceeds bounded sample window';
      state.sampledAt = new Date().toISOString();
      return state;
    }
    // Partial trailing write — keep offset, wait for more bytes.
    state.offset = meta.startOffset;
    state.sampledAt = new Date().toISOString();
    return state;
  }

  const completeEnd = lastNl + 1;
  const parseStart = state.skippingOversizedRecord ? buf.indexOf(0x0a) + 1 : 0;
  state.skippingOversizedRecord = false;
  const completeText = buf.subarray(parseStart, completeEnd).toString('utf8');
  for (const line of completeText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (state.discardNextRecord) {
        // The previous writer's in-flight record, completed after the pin. Its usage is
        // theirs, so the counters must not move — but for a runner that restates session
        // totals the reading is still the session's position, and leaving the reference
        // behind would charge this run the gap on the very next record.
        const before = state;
        const applied = applyRecord(state, obj);
        state = {
          ...before,
          lastCumulative: applied.lastCumulative,
          claudeMessageIds: applied.claudeMessageIds,
          discardNextRecord: false,
        };
        continue;
      }
      state = applyRecord(state, obj);
    } catch {
      state.integrityFailureReason = 'session transcript contains malformed JSONL record';
      state.unavailableReason = state.integrityFailureReason;
    }
  }
  state.offset = meta.startOffset + completeEnd;
  state.sampledAt = new Date().toISOString();
  return state;
}

/**
 * Incrementally sample a local transcript file.
 *
 * Only complete newline-terminated JSONL records advance the durable offset.
 * Incomplete trailing bytes (split writes) leave the offset at the incomplete
 * record so the next poll re-reads and counts it when finished.
 */
export async function sampleSessionUsageIncremental(params: {
  filePath: string;
  prior: IncrementalSessionUsageState;
  applyRecord: (
    state: IncrementalSessionUsageState,
    record: Record<string, unknown>,
  ) => IncrementalSessionUsageState;
}): Promise<IncrementalSessionUsageResult> {
  const { filePath, prior, applyRecord } = params;
  try {
    const st = await stat(filePath);
    if (st.isDirectory()) {
      // Keep prior accounting. Returning fresh state here let a transient
      // file-to-directory resolution forget where counting had reached, so when the file
      // came back sampling restarted from zero — silently charging a retained parent's
      // history or forgetting this run's own usage.
      const next = {
        ...prior,
        unavailableReason: 'directory session transcripts are not incrementally sampled',
        sampledAt: new Date().toISOString(),
      };
      return {
        turns: null,
        totalTokens: null,
        availability: 'unavailable',
        unavailableReason: next.unavailableReason,
        nextState: next,
      };
    }

    const fileId = `${st.dev}:${st.ino}`;
    const continuityLost =
      prior.path !== null &&
      (prior.path !== filePath ||
        prior.offset > st.size ||
        (prior.fileId !== undefined && prior.fileId !== fileId));
    // Consumed bytes mean accounting started, pin or not — see the gateway sampler.
    if (continuityLost && (prior.baselineCaptured || prior.offset > 0)) {
      const integrityFailureReason = 'session transcript changed after budget accounting began';
      return {
        turns: null,
        totalTokens: null,
        availability: 'unavailable',
        unavailableReason: integrityFailureReason,
        nextState: {
          ...prior,
          path: filePath,
          size: st.size,
          mtimeMs: st.mtimeMs,
          integrityFailureReason,
          unavailableReason: integrityFailureReason,
          sampledAt: new Date().toISOString(),
        },
      };
    }

    // Cache only when the file is unchanged *and* we have already consumed through
    // EOF (bounded samples may leave offset < size while size/mtime stay fixed).
    if (
      prior.path === filePath &&
      prior.size === st.size &&
      prior.mtimeMs === st.mtimeMs &&
      prior.offset >= st.size
    ) {
      if (prior.integrityFailureReason) {
        return {
          turns: null,
          totalTokens: null,
          availability: 'unavailable',
          unavailableReason: prior.integrityFailureReason,
          nextState: { ...prior, sampledAt: new Date().toISOString() },
        };
      }
      return {
        turns: prior.turns,
        totalTokens: prior.totalTokens,
        availability: prior.turns > 0 || prior.totalTokens > 0 ? 'cached' : 'available',
        nextState: { ...prior, sampledAt: new Date().toISOString() },
      };
    }

    // Truncation / rotate — restart from byte 0.
    let state: IncrementalSessionUsageState =
      prior.path === filePath && prior.offset <= st.size
        ? { ...prior, path: filePath, size: st.size, mtimeMs: st.mtimeMs, fileId }
        : {
            ...emptyIncrementalSessionUsageState(),
            path: filePath,
            size: st.size,
            mtimeMs: st.mtimeMs,
            fileId,
          };

    const start = state.offset;
    if (start >= st.size) {
      state.size = st.size;
      state.mtimeMs = st.mtimeMs;
      state.sampledAt = new Date().toISOString();
      return {
        turns: state.turns,
        totalTokens: state.totalTokens,
        availability: 'available',
        nextState: state,
      };
    }

    // Bound memory: process at most MAX bytes of new data per sample. Further
    // growth is consumed on later polls (offset advances).
    const unread = st.size - start;
    const readAt = async (length: number): Promise<Buffer> => {
      const target = Buffer.alloc(length);
      const fh = await open(filePath, 'r');
      try {
        await fh.read(target, 0, length, start);
      } finally {
        await fh.close();
      }
      return target;
    };
    // maxWindow is the cap we were willing to read, never the bytes actually read: a
    // short read is a partial trailing write to wait on, not an oversized record.
    let windowCap = INCREMENTAL_SESSION_USAGE_MAX_BYTES_PER_SAMPLE;
    let length = Math.min(unread, windowCap);
    let buf = await readAt(length);
    // A full window with no boundary means one record is larger than it. Widen once
    // before skipping so a large usage-bearing record still gets counted.
    if (bufferHasNoRecordBoundary(buf) && length === windowCap) {
      const widened = Math.min(unread, INCREMENTAL_SESSION_USAGE_MAX_OVERSIZED_BYTES);
      if (widened > length) {
        windowCap = INCREMENTAL_SESSION_USAGE_MAX_OVERSIZED_BYTES;
        length = widened;
        buf = await readAt(length);
      }
    }

    const advanced = advanceIncrementalFromBytes(state, buf, applyRecord, {
      startOffset: start,
      fileSize: st.size,
      mtimeMs: st.mtimeMs,
      filePath,
      maxWindow: windowCap,
    });
    if (advanced.integrityFailureReason) {
      return {
        turns: null,
        totalTokens: null,
        availability: 'unavailable',
        unavailableReason: advanced.integrityFailureReason,
        nextState: advanced,
      };
    }
    return {
      turns: advanced.turns,
      totalTokens: advanced.totalTokens,
      availability: 'available',
      nextState: advanced,
    };
  } catch (err) {
    // Keep the transcript identity the state is actually counting. Stamping the
    // requested path onto the prior offset makes a later continuity check look intact,
    // so sampling would resume mid-file against a different session's accounting.
    const next = {
      ...prior,
      unavailableReason: (err as Error).message,
      sampledAt: new Date().toISOString(),
    };
    return {
      turns: null,
      totalTokens: null,
      availability: 'unavailable',
      unavailableReason: next.unavailableReason,
      nextState: next,
    };
  }
}

// ─── Tool calls ──────────────────────────────────────────────────────────────

/** One `tool_usage=` line from the runner's adapter over the same transcript and window. */
async function toolUsageLines(
  runner: string,
  sessionFile: string,
  home: string,
  window: SessionUsageWindow | undefined,
  marks: ChecklistMark[] | undefined,
  snapshot?: ToolUsageStream,
): Promise<string[]> {
  if (!toolUsageAdapter(runner)) return [];
  try {
    const toolWindow = window
      ? { startedAt: window.startedAt, completedAt: window.completedAt }
      : undefined;
    const usage = snapshot
      ? countToolUsage(snapshot, marks ?? [], toolWindow)
      : await measureToolUsage({
          runner,
          sessionPath: sessionFile,
          marks,
          home,
          window: toolWindow,
        });
    return [`tool_usage=${JSON.stringify(usage)}`];
  } catch (error) {
    // Token totals above are complete without tool counts; the receipt names the gap instead.
    const reason = error instanceof Error ? error.message : String(error);
    return [`tool_usage_error=${reason.replace(/\s+/g, ' ')}`];
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Run a session-usage action (snapshot / report / total) for a slot and return
 * the combined output as a single string — same text the bash script printed to
 * stdout. HOME is read at call time via process.env.HOME ?? os.homedir() so
 * that test harnesses which override process.env.HOME before calling see the
 * correct temp directory.
 */
export async function runSessionUsage(params: {
  /** Slot repo path (remote-repo): used only when forcedPath is not provided. */
  repo: string;
  slotId: string;
  action: SessionAction;
  /** Override: skip auto-discovery and use this transcript file/directory directly. */
  forcedPath?: string;
  /** Override: runner name when forcedPath is set. Falls back to path-based heuristic. */
  forcedRunner?: string | null;
  /** Worker pool environment for in-process pricing; never written to the transcript. */
  environment?: NodeJS.ProcessEnv;
  /** Credential-free prices resolved through the owning worker's environment. */
  liteLlmPrices?: ReadonlyMap<string, PiModelCostMetadata>;
  /** Canonical LiteLLM endpoint digest that `liteLlmPrices` were loaded from. */
  liteLlmEndpointId?: string;
  /**
   * Endpoint-bound gateway prices for a remote tmux Pi receipt. When set, `liteLlmPrices`
   * and the environment's LiteLLM lookup are not used for that receipt.
   */
  liteLlmRoute?: LiteLlmRoutePrices;
  /** Attribute only usage first recorded during this run. No shared snapshot files. */
  usageWindow?: SessionUsageWindow;
  /** Checklist marks of the run's attempt; `total` splits tool calls, tokens and time at them. */
  checklistMarks?: ChecklistMark[];
}): Promise<string> {
  const { repo, slotId, action, forcedPath, forcedRunner, environment = process.env } = params;

  // Read HOME at call time — not at module load — so tests that set
  // process.env.HOME before invoking see the correct temp directory.
  const home = process.env.HOME ?? os.homedir();

  let runner: string;
  let sessionFile: string;
  let snapshotFile: string;

  if (forcedPath) {
    sessionFile = forcedPath;
    // Match Python: empty/missing forced_runner falls back to path-based heuristic.
    runner = (forcedRunner || null) ?? (forcedPath.includes('.claude/') ? 'claude' : 'codex');
    snapshotFile = path.join(path.dirname(forcedPath), `.usage-snapshot-${slotId}.json`);
  } else {
    const chosen = await chooseSession(home, repo, slotId);
    runner = chosen.runner;
    sessionFile = chosen.sessionFile;
    snapshotFile = chosen.snapshotFile;
  }

  const name = await sessionName(sessionFile);

  if (action === 'snapshot') {
    const totals = await summarize(
      runner,
      sessionFile,
      home,
      environment,
      params.liteLlmPrices,
      undefined,
      params.liteLlmRoute,
      params.liteLlmEndpointId,
    );
    const data: SnapshotData = { runner, session: name, path: sessionFile, totals };
    await writeFile(snapshotFile, JSON.stringify(data), 'utf-8');
    return `Snapshot saved: ${name}\n`;
  }

  if (action === 'report') {
    let snapshotRaw: string;
    try {
      snapshotRaw = await readFile(snapshotFile, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error("ERROR: No snapshot found. Run 'snapshot' before delivering the prompt.");
      }
      // Permission/IO failures are real errors, not a missing snapshot.
      throw err;
    }
    const snapData = JSON.parse(snapshotRaw) as SnapshotData;
    const current = await summarize(
      runner,
      sessionFile,
      home,
      environment,
      params.liteLlmPrices,
      undefined,
      params.liteLlmRoute,
      params.liteLlmEndpointId,
    );
    const base = snapData.totals;
    const header = [
      `Session:  ${name}`,
      `Runner:   ${runner}`,
      `Snapshot: ${snapData.session}`,
      `---`,
    ];
    const diff: SessionTotals = {
      cost_reason: current.cost_reason ?? base.cost_reason,
      model: current.model,
      turns: current.turns - base.turns,
      input_tokens: current.input_tokens - base.input_tokens,
      output_tokens: current.output_tokens - base.output_tokens,
      cache_creation: current.cache_creation - base.cache_creation,
      cache_read: current.cache_read - base.cache_read,
      reasoning_output_tokens: current.reasoning_output_tokens - base.reasoning_output_tokens,
      total_tokens: current.total_tokens - base.total_tokens,
      cost_usd:
        current.cost_usd !== null && base.cost_usd !== null
          ? current.cost_usd - base.cost_usd
          : null,
    };
    return [...header, ...formatTotals(diff)].join('\n') + '\n';
  }

  if (action === 'total') {
    const window = params.usageWindow;
    if (window?.nativeLeaseIds)
      throw new Error('Native usage window requires execution node journal resolution');
    if (
      window &&
      (!Number.isFinite(Date.parse(window.startedAt)) ||
        (window.completedAt !== undefined &&
          (!Number.isFinite(Date.parse(window.completedAt)) ||
            Date.parse(window.completedAt) < Date.parse(window.startedAt))))
    )
      throw new Error('Invalid run usage window');
    // One native journal snapshot supplies the totals, line count and step split, so a turn
    // appended while the receipt is assembled cannot reach only some of them.
    const journal = runner === 'antigravity' ? await readNativeJournal(sessionFile) : undefined;
    let piToolStream: ToolUsageStream | undefined;
    let current: SessionTotals;
    if (journal) {
      current = summarizeAntigravityJournal(journal, window && parseUsageWindow(window));
    } else if (runner === 'pi') {
      const pi = await summarizePi(
        sessionFile,
        environment,
        params.liteLlmPrices,
        window && parseUsageWindow(window),
        params.liteLlmRoute,
        params.liteLlmEndpointId,
        true,
      );
      current = pi.totals;
      piToolStream = pi.toolStream;
    } else {
      current = await summarize(
        runner,
        sessionFile,
        home,
        environment,
        params.liteLlmPrices,
        window,
        params.liteLlmRoute,
        params.liteLlmEndpointId,
      );
    }
    const lines = journal ? journal.lines : await sessionLineCount(sessionFile);
    const header = [`Session:  ${name}`, `Runner:   ${runner}`, `Lines:    ${lines}`, `---`];
    return (
      [
        ...header,
        ...(window ? [`usage_window=${JSON.stringify(window)}`] : []),
        ...formatTotals(current),
        ...(await toolUsageLines(
          runner,
          sessionFile,
          home,
          window,
          params.checklistMarks,
          (journal && antigravityToolUsageStream(journal)) ?? piToolStream,
        )),
      ].join('\n') + '\n'
    );
  }

  throw new Error(`Unknown action: ${action}`);
}
