// Who answers an accepted-result debrief: the run's API provider, or its subscription Claude CLI.
import type { AgentContext, Run } from '@farmslot/protocol';

import { callClaudeReadOnly } from '../host-services/claude-read-only.js';
import { resolveAuth } from '../llm/auth-resolve.js';
import { callLLM, piModels } from '../llm/index.js';
import type { DebriefModelRoute } from '../runners/debrief-context.js';
import { getRunnerDefinition, isKnownRunner } from '../runners/registry.js';

import { buildTranscriptDigest } from './transcript-digest.js';
import { readCapturedTranscript } from './worker-transcript.js';

const USAGE_ROLE = 'task-debrief';
const API_TIMEOUT_MS = 60_000;
const CLI_TIMEOUT_MS = 180_000;

export type DebriefProvider =
  | ({ kind: 'api' } & DebriefModelRoute)
  | { kind: 'claude-cli'; model: string };

export class DebriefDeadlineError extends Error {
  constructor() {
    super('Task debrief provider deadline exceeded.');
    this.name = 'DebriefDeadlineError';
  }
}

/** The model of a run whose own runner is the Claude CLI; its login already owns the conversation. */
function claudeCliModel(run: Run, context: AgentContext): string | undefined {
  if (!context.runner || !isKnownRunner(context.runner)) return undefined;
  const definition = getRunnerDefinition(context.runner);
  if (!definition.headlessPrintExecutables?.includes('claude')) return undefined;
  return [run.metrics.actualModel, context.model, run.metrics.model, definition.defaultModel].find(
    (model): model is string => !!model && model !== 'unknown' && definition.acceptsModel(model),
  );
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
  return models.getModel(route.provider, route.model) && (await resolveAuth(route.provider))
    ? { kind: 'api', ...route }
    : undefined;
}

/**
 * The conversation a provider is sent. The API keeps its short excerpt; the CLI gets the bounded
 * digest of the whole transcript, which marks what it shortens and keeps failed results.
 */
export async function debriefConversation(
  provider: DebriefProvider,
  run: Run,
  context: AgentContext,
  excerpt: readonly string[],
): Promise<string> {
  if (provider.kind === 'api' || !context.runnerSessionArchive) return excerpt.join('\n');
  const archive = context.runnerSessionArchive;
  return buildTranscriptDigest([await readCapturedTranscript(run.id, context.id, archive)]).text;
}

/** Interactive models fence a JSON reply; the fence is not part of the answer. */
function unfenced(text: string): string {
  return /^```(?:json)?\n([\s\S]*)\n```$/u.exec(text.trim())?.[1] ?? text;
}

export async function askDebriefProvider(
  provider: DebriefProvider,
  userPrompt: string,
): Promise<string> {
  const controller = new AbortController();
  const timeoutMs = provider.kind === 'api' ? API_TIMEOUT_MS : CLI_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DebriefDeadlineError());
    }, timeoutMs);
  });
  const ask = async () => {
    if (provider.kind === 'claude-cli') {
      const { text } = await callClaudeReadOnly({
        model: provider.model,
        prompt: userPrompt,
        usageRole: USAGE_ROLE,
        timeoutMs,
        signal: controller.signal,
      });
      return unfenced(text);
    }
    const { text } = await callLLM({
      provider: provider.provider,
      model: provider.model,
      userPrompt,
      usageRole: USAGE_ROLE,
      maxTokens: 2400,
      allowCliFallback: false,
      signal: controller.signal,
    });
    return text;
  };
  try {
    return await Promise.race([ask(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
