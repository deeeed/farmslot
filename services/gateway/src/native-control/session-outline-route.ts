// `native.session.outline.*`: opt-in chapter titles, written by the model the operator chose.
import {
  isChapterModel,
  isNativeSessionId,
  isRecord,
  Methods,
  NATIVE_SESSION_OUTLINE_CHANGED,
  type NativeSessionOutlineResult,
  type NativeSessionReadResult,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { resolveAuth } from '../llm/auth-resolve.js';
import { getLLMConfig, hasExplicitGatewayLlmConfig } from '../llm/config.js';
import { callLLM, resolveTier } from '../llm/index.js';
import { LITELLM_PROVIDER, readLiteLlmRoute } from '../llm/litellm.js';
import { authorizeNativeCaller } from '../methods/native-session.js';
import { getOperatorPrefs } from '../methods/operator-prefs.js';
import { nativeConversations } from '../resources/native-conversations.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { nativeRouteOwner } from '../security/native-standalone.js';

import { CHAPTER_SYSTEM_PROMPT } from './session-outline.js';
import { OutlineEngine } from './session-outline-engine.js';
import { OutlineStore, type OutlineTarget } from './session-outline-store.js';

const MODEL_DEADLINE_MS = 60_000;
const MAX_REPLY_TOKENS = 4_000;

async function readPage(target: OutlineTarget, params: { after?: number; limit: number }) {
  const page = (await routeNativeExecution(target.owner, Methods.NATIVE_SESSION_READ, {
    executionNodeId: target.executionNodeId,
    sessionId: target.sessionId,
    ...params,
  })) as NativeSessionReadResult;
  if (page.session.ownerPrincipalId !== target.owner)
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Session belongs to another principal scope');
  return page;
}

async function askModel(reference: string, userPrompt: string): Promise<string> {
  const split = reference.indexOf('/');
  const { text } = await callLLM({
    provider: reference.slice(0, split),
    model: reference.slice(split + 1),
    systemPrompt: CHAPTER_SYSTEM_PROMPT,
    userPrompt,
    maxTokens: MAX_REPLY_TOKENS,
    signal: AbortSignal.timeout(MODEL_DEADLINE_MS),
    usageRole: 'session-chapters',
    // The chosen model writes the titles or nothing does: no other one may read the session.
    allowCliFallback: false,
  });
  return text;
}

const engine = new OutlineEngine(new OutlineStore(), {
  now: () => Date.now(),
  readPage,
  askModel,
  publish: ({ executionNodeId, owner, sessionId }) =>
    nativeConversations.notifyViewers(
      { nodeId: executionNodeId, owner, sessionId },
      NATIVE_SESSION_OUTLINE_CHANGED,
    ),
});

/** The cheapest tier of the provider this gateway already uses. */
async function gatewayChapterModel(): Promise<string> {
  const { defaultProvider } = getLLMConfig();
  if (!hasExplicitGatewayLlmConfig() && (await resolveAuth(defaultProvider)) === null) {
    const model = readLiteLlmRoute()?.defaultModel;
    if (model) return `${LITELLM_PROVIDER}/${model}`;
  }
  return `${defaultProvider}/${resolveTier(defaultProvider, 'fast')}`;
}

function outlineTarget(value: unknown, principal: Principal, allowed: readonly string[]) {
  if (!isRecord(value) || Object.keys(value).some((key) => !allowed.includes(key)))
    throw new GatewayMethodError('INVALID_PARAMS', `Expected only ${allowed.join(', ')}`);
  if (!isNativeSessionId(value.sessionId))
    throw new GatewayMethodError('INVALID_PARAMS', 'sessionId must be a lowercase session UUID');
  if (value.executionNodeId !== undefined && typeof value.executionNodeId !== 'string')
    throw new GatewayMethodError('INVALID_PARAMS', 'executionNodeId must be a string');
  const executionNodeId = value.executionNodeId || 'local';
  const target: OutlineTarget = {
    owner: nativeRouteOwner(principal, executionNodeId),
    executionNodeId,
    sessionId: value.sessionId,
  };
  return { target, params: value };
}

async function outlineResult(
  target: OutlineTarget,
  principal: Principal,
): Promise<NativeSessionOutlineResult> {
  const [{ preferences }, stored] = await Promise.all([
    getOperatorPrefs(principal, undefined),
    engine.read(target),
  ]);
  const preferred = preferences['chat.chapters.model'];
  return {
    enabled: preferences['chat.chapters.enabled'],
    model: stored.model ?? (preferred || (await gatewayChapterModel())),
    modelSource: stored.model ? 'session' : preferred ? 'preference' : 'gateway',
    running: stored.running,
    ...(stored.outline ? { outline: stored.outline } : {}),
    ...(stored.error ? { error: stored.error } : {}),
    ...(stored.retryAt ? { retryAt: stored.retryAt } : {}),
  };
}

export async function nativeSessionOutlineRoute(
  method: string,
  value: unknown,
  principal: Principal,
): Promise<NativeSessionOutlineResult> {
  authorizeNativeCaller(principal);
  const base = ['sessionId', 'executionNodeId'];
  if (method === Methods.NATIVE_SESSION_OUTLINE_GET)
    return outlineResult(outlineTarget(value, principal, base).target, principal);
  if (method !== Methods.NATIVE_SESSION_OUTLINE_UPDATE)
    throw new GatewayMethodError('METHOD_NOT_FOUND', `Unknown outline method ${method}`);
  const { target, params } = outlineTarget(value, principal, [...base, 'model', 'refresh']);
  if (params.refresh !== undefined && params.refresh !== true)
    throw new GatewayMethodError('INVALID_PARAMS', 'refresh must be true');
  // Proves the session is the caller's own before anything is kept for it.
  await readPage(target, { limit: 1 });
  if (params.model !== undefined) {
    if (params.model !== null && !isChapterModel(params.model))
      throw new GatewayMethodError('INVALID_PARAMS', 'model must be "provider/model" or null');
    await engine.setModel(target, params.model);
  }
  if (params.refresh) {
    const { enabled, model } = await outlineResult(target, principal);
    if (!enabled)
      throw new GatewayMethodError('INVALID_STATE', 'Model-written chapters are off', {
        userAction: 'turn on model-written chapter titles in chat settings',
      });
    await engine.refresh(target, model);
  }
  return outlineResult(target, principal);
}
