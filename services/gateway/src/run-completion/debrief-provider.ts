// Who answers an accepted-result debrief: the run's API provider, or its subscription Claude CLI.
import { type AgentContext, type Run, taskDebriefResponseSchema } from '@farmslot/protocol';

import { callClaudeReadOnly } from '../host-services/claude-read-only.js';
import { resolveAuth } from '../llm/auth-resolve.js';
import { callLLM, piModels } from '../llm/index.js';
import type { DebriefModelRoute } from '../runners/debrief-context.js';
import { AMBIENT_ACCOUNT_LABEL } from '../runners/provider-accounts.js';
import { getRunnerDefinition, isKnownRunner } from '../runners/registry.js';

import { buildTranscriptDigest, TRANSCRIPT_DIGEST_MAX_BYTES } from './transcript-digest.js';

const USAGE_ROLE = 'task-debrief';
const TIMEOUT_MS = 180_000;
/** Reasoning tokens count against the cap: a reasoning model can spend thousands before its answer. */
const API_MAX_TOKENS = 16_000;
/** Below the usual three to four, because commands, paths and hashes split into more tokens. */
const BYTES_PER_TOKEN = 2.5;
/** Less than this cannot hold a few failed results with their calls, so the model is not asked. */
const MIN_DIGEST_BYTES = 32_000;

export type DebriefProvider =
  | ({ kind: 'api'; contextWindow: number; maxTokens: number } & DebriefModelRoute)
  | { kind: 'claude-cli'; model: string };

export class DebriefDeadlineError extends Error {
  constructor() {
    super('Task debrief provider deadline exceeded.');
    this.name = 'DebriefDeadlineError';
  }
}

export class DebriefTruncatedError extends Error {
  constructor() {
    super('Task debrief provider answer was cut at its output token limit.');
    this.name = 'DebriefTruncatedError';
  }
}

/** The model of a run whose own runner is the Claude CLI; its login already owns the conversation. */
function claudeCliModel(run: Run, context: AgentContext): string | undefined {
  if (!context.runner || !isKnownRunner(context.runner)) return undefined;
  // A selected native profile is another account, and such a run records no account label.
  if (run.nativeProfile || context.nativeSession?.profile) return undefined;
  const definition = getRunnerDefinition(context.runner);
  if (!definition.headlessPrintExecutables?.includes('claude')) return undefined;
  return [run.metrics.actualModel, context.model, run.metrics.model, definition.defaultModel].find(
    (model): model is string => !!model && model !== 'unknown' && definition.acceptsModel(model),
  );
}

/** Whether no account was bound, so the host's own login may see the conversation. */
export function ranOnHostLogin(run: Run, context: AgentContext): boolean {
  const label = run.metrics.providerAccountLabel;
  // The launch recorded what `ambient` meant; today's account configuration may differ.
  return !label || (label === AMBIENT_ACCOUNT_LABEL && context.nativeSession?.hostLogin === true);
}

export async function resolveDebriefProvider(
  run: Run,
  context: AgentContext,
  route: DebriefModelRoute | undefined,
): Promise<DebriefProvider | undefined> {
  if (!route) {
    const model = claudeCliModel(run, context);
    return model ? { kind: 'claude-cli', model } : undefined;
  }
  const models = await piModels();
  const model = models.getModel(route.provider, route.model);
  if (!model || !(await resolveAuth(route.provider))) return undefined;
  const { contextWindow } = model;
  // The answer shares the window with the question: a small model keeps most of it for reading.
  const maxTokens = Math.min(API_MAX_TOKENS, model.maxTokens, Math.floor(contextWindow / 4));
  return { kind: 'api', ...route, contextWindow, maxTokens };
}

/** The digest size that leaves the model room for the rest of the question and its answer. */
function digestMaxBytes(provider: DebriefProvider, prompt: string): number {
  if (provider.kind === 'claude-cli') return TRANSCRIPT_DIGEST_MAX_BYTES;
  const readable = (provider.contextWindow - provider.maxTokens) * BYTES_PER_TOKEN;
  const room = Math.floor(readable - Buffer.byteLength(debriefQuestion(prompt, '')));
  return Math.min(TRANSCRIPT_DIGEST_MAX_BYTES, room);
}

/**
 * The conversation a provider is sent: the digest of the whole transcript, with its tool calls and
 * their results, cut to fit the model beside `prompt`. It marks what it shortens and keeps failed
 * results. Undefined when the model's context window is too small for a useful one.
 */
export function debriefConversation(
  provider: DebriefProvider,
  prompt: string,
  transcript: string,
): string | undefined {
  const maxBytes = digestMaxBytes(provider, prompt);
  return maxBytes < MIN_DIGEST_BYTES
    ? undefined
    : buildTranscriptDigest([transcript], maxBytes).text;
}

/** The whole question: the frozen prompt, the limits its answer is validated against, the evidence. */
export function debriefQuestion(prompt: string, quotedConversation: string): string {
  return [
    prompt,
    `The reply is rejected unless it matches this JSON Schema, including every length limit:\n${JSON.stringify(taskDebriefResponseSchema)}`,
    // Models count characters loosely and otherwise write right up to a limit.
    'Keep every string below 80% of its maxLength: one character over a limit rejects the whole reply.',
    'When observations were requested, each candidate cites at least one of their IDs, without repeats, and only IDs answered as explained or disputed. When none was requested, answers is an empty array, and candidates are still welcome, each with an empty observationIds array.',
    `Quoted retained conversation (transcript digest):\n${quotedConversation}`,
  ].join('\n\n');
}

/**
 * Models may fence a JSON reply and add prose around it; only the fenced text is the answer. JSON
 * strings hold no raw newline, so a fence line never falls inside one (`^` with the `m` flag would
 * also match after U+2028, which they may hold). With any other fence line,
 * even an unclosed one, the answer is ambiguous and stays as sent, which the caller cannot parse.
 */
function unfenced(text: string): string {
  if (text.match(/(?:^|\n)[ \t]*```/gu)?.length !== 2) return text;
  const fence = /(?:^|\n)[ \t]*```(?:json)?[ \t]*\r?\n([\s\S]*?)\n[ \t]*```[ \t]*(?:\r?\n|$)/iu;
  return fence.exec(text)?.[1] ?? text;
}

export async function askDebriefProvider(
  provider: DebriefProvider,
  userPrompt: string,
): Promise<string> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DebriefDeadlineError());
    }, TIMEOUT_MS);
  });
  const ask = async () => {
    if (provider.kind === 'claude-cli') {
      const { text } = await callClaudeReadOnly({
        model: provider.model,
        prompt: userPrompt,
        usageRole: USAGE_ROLE,
        timeoutMs: TIMEOUT_MS,
        signal: controller.signal,
      });
      return unfenced(text);
    }
    const { text, stopReason } = await callLLM({
      provider: provider.provider,
      model: provider.model,
      userPrompt,
      usageRole: USAGE_ROLE,
      maxTokens: provider.maxTokens,
      allowCliFallback: false,
      signal: controller.signal,
    });
    if (stopReason === 'length') throw new DebriefTruncatedError();
    return unfenced(text);
  };
  try {
    return await Promise.race([ask(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
