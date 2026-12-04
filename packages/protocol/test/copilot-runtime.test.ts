import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type ChatAbortResult,
  type ChatArtifactKind,
  ChatMethods,
  type ChatSendResult,
  type CopilotArtifactsGetParams,
  type CopilotArtifactsGetResult,
  type CopilotArtifactsListParams,
  type CopilotArtifactsListResult,
  type CopilotArtifactsRegisterParams,
  type CopilotArtifactsRegisterResult,
  type CopilotConfigureParams,
  type CopilotMemoryAppendParams,
  type CopilotMemoryAppendResult,
  type CopilotMemoryGetResult,
  type CopilotMemorySetParams,
  type CopilotMemorySetResult,
  CopilotRuntimeMethods,
  type CopilotRuntimeSession,
  type CopilotSoulGetResult,
  type CopilotSoulSetParams,
  type CopilotSoulSetResult,
  type CopilotStartParams,
  type CopilotStatusResult,
  DEFAULT_COPILOT_HYGIENE_POLICY,
  Events,
  MAX_COPILOT_HANDOVER_BYTES,
  MAX_COPILOT_MEMORY_BYTES,
  MAX_COPILOT_SOUL_BYTES,
  MAX_PERSISTED_CHAT_ARTIFACTS,
  MAX_STANDALONE_HTML_ARTIFACT_BYTES,
  Methods,
  type PersistedChatArtifactRecord,
  type PersistedChatArtifactSummary,
} from '../src/index.js';

test('Co-Pilot runtime and compatibility method names remain stable', () => {
  assert.deepEqual(CopilotRuntimeMethods, {
    status: 'copilot.status',
    configure: 'copilot.configure',
    start: 'copilot.start',
    stop: 'copilot.stop',
    soulGet: 'copilot.soul.get',
    soulSet: 'copilot.soul.set',
    memoryGet: 'copilot.memory.get',
    memorySet: 'copilot.memory.set',
    memoryAppend: 'copilot.memory.append',
    artifactsList: 'copilot.artifacts.list',
    artifactsGet: 'copilot.artifacts.get',
    artifactsRegister: 'copilot.artifacts.register',
  });
  assert.equal(CopilotRuntimeMethods.status, Methods.COPILOT_STATUS);
  assert.equal(CopilotRuntimeMethods.configure, Methods.COPILOT_CONFIGURE);
  assert.equal(CopilotRuntimeMethods.start, Methods.COPILOT_START);
  assert.equal(CopilotRuntimeMethods.stop, Methods.COPILOT_STOP);
  assert.equal(CopilotRuntimeMethods.soulGet, Methods.COPILOT_SOUL_GET);
  assert.equal(CopilotRuntimeMethods.soulSet, Methods.COPILOT_SOUL_SET);
  assert.equal(CopilotRuntimeMethods.memoryGet, Methods.COPILOT_MEMORY_GET);
  assert.equal(CopilotRuntimeMethods.memorySet, Methods.COPILOT_MEMORY_SET);
  assert.equal(CopilotRuntimeMethods.memoryAppend, Methods.COPILOT_MEMORY_APPEND);
  assert.equal(CopilotRuntimeMethods.artifactsList, Methods.COPILOT_ARTIFACTS_LIST);
  assert.equal(CopilotRuntimeMethods.artifactsGet, Methods.COPILOT_ARTIFACTS_GET);
  assert.equal(CopilotRuntimeMethods.artifactsRegister, Methods.COPILOT_ARTIFACTS_REGISTER);
  assert.equal(MAX_PERSISTED_CHAT_ARTIFACTS, 30);
  assert.equal(MAX_STANDALONE_HTML_ARTIFACT_BYTES, 2 * 1024 * 1024);
  const artifactKind: ChatArtifactKind = 'html';
  const artifactSummary: PersistedChatArtifactSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    kind: artifactKind,
    title: 'Eval Report',
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    byteLength: 42,
    sourceKind: 'run-report',
    runId: 'run-1',
    reportPath: 'artifacts/report.html',
    httpPath: '/api/copilot-artifact?id=11111111-1111-4111-8111-111111111111',
  };
  const artifactRecord: PersistedChatArtifactRecord = {
    ...artifactSummary,
    html: '<h1>Report</h1>',
  };
  const listParams: CopilotArtifactsListParams = { limit: 10, kind: 'html' };
  const listResult: CopilotArtifactsListResult = {
    artifacts: [artifactSummary],
    maxItems: MAX_PERSISTED_CHAT_ARTIFACTS,
  };
  const getParams: CopilotArtifactsGetParams = { id: artifactSummary.id };
  const getResult: CopilotArtifactsGetResult = { artifact: artifactRecord };
  const registerParams: CopilotArtifactsRegisterParams = {
    runId: 'run-1',
    artifactPath: 'artifacts/report.html',
  };
  const registerResult: CopilotArtifactsRegisterResult = {
    artifact: artifactSummary,
    created: true,
  };
  assert.equal(listParams.limit, 10);
  assert.equal(listResult.artifacts.length, 1);
  assert.equal(getParams.id, getResult.artifact.id);
  assert.equal(registerParams.runId, registerResult.artifact.runId);
  assert.equal(MAX_COPILOT_SOUL_BYTES, 16 * 1024);
  assert.equal(MAX_COPILOT_MEMORY_BYTES, 16 * 1024);
  assert.equal(MAX_COPILOT_HANDOVER_BYTES, 4096);
  assert.deepEqual(DEFAULT_COPILOT_HYGIENE_POLICY, {
    autoRollover: true,
    rolloverContextPercent: 65,
    hardContextPercent: 80,
    maxSessionAgeHours: 24,
    idleMinutesBeforeRollover: 15,
  });
  const hygieneConfig: CopilotConfigureParams = {
    autoRollover: true,
    rolloverContextPercent: 60,
    hardContextPercent: 85,
    maxSessionAgeHours: 12,
    idleMinutesBeforeRollover: 10,
  };
  assert.equal(hygieneConfig.rolloverContextPercent, 60);
  const rotateStart: CopilotStartParams = { mode: 'rotate', reason: 'operator-requested' };
  assert.equal(rotateStart.mode, 'rotate');
  const soulGet: CopilotSoulGetResult = {
    path: '/home/operator/.farmslot/state/copilot-runtime/SOUL.md',
    content: '# Soul',
    defaultContent: '# Default',
    isCustom: true,
    updatedAt: '2026-12-02T00:00:00.000Z',
  };
  const soulSetParams: CopilotSoulSetParams = { content: '# Soul' };
  const soulSetResult: CopilotSoulSetResult = {
    ...soulGet,
    bootstrapRefreshed: true,
    restartRecommended: true,
  };
  assert.equal(soulSetParams.content, soulSetResult.content);
  assert.equal(soulSetResult.bootstrapRefreshed, true);
  assert.equal(soulSetResult.restartRecommended, true);
  const memoryGet: CopilotMemoryGetResult = {
    path: '/home/operator/.farmslot/state/copilot-runtime/MEMORY.md',
    enabled: false,
    content: '',
    byteLength: 0,
    maxBytes: MAX_COPILOT_MEMORY_BYTES,
  };
  const memorySetParams: CopilotMemorySetParams = {
    enabled: true,
    content: '## Preferences\n- Keep answers concise.\n',
  };
  const memorySetResult: CopilotMemorySetResult = {
    ...memoryGet,
    enabled: true,
    content: memorySetParams.content ?? '',
    byteLength: Buffer.byteLength(memorySetParams.content ?? '', 'utf8'),
    updatedAt: '2026-12-03T00:00:00.000Z',
    bootstrapRefreshed: true,
    restartRecommended: true,
  };
  const memoryAppendParams: CopilotMemoryAppendParams = {
    entry: 'Prefer macpro for canary builds.',
    section: 'Preferences',
  };
  const memoryAppendResult: CopilotMemoryAppendResult = {
    ...memorySetResult,
    appended: true,
    duplicate: false,
  };
  assert.equal(memorySetResult.enabled, true);
  assert.equal(memoryAppendParams.section, 'Preferences');
  assert.equal(memoryAppendResult.appended, true);
  assert.equal(memoryAppendResult.duplicate, false);
  assert.equal('send' in ChatMethods, false);
  assert.equal(ChatMethods.archive, 'chat.archive');
  assert.equal('abort' in ChatMethods, false);
  assert.equal(Events.COPILOT_RUNTIME_UPDATED, 'copilot.runtime.updated');
});

test('one client-neutral session shape carries lifecycle, checkout, delivery, workload, and binding', () => {
  const session: CopilotRuntimeSession = {
    runtimeId: 'gateway-copilot',
    status: 'running',
    nativeSession: { sessionId: 'singleton', executionNodeId: 'local' },
    runner: 'cursor',
    model: 'test-model',
    safetyTier: 'sandboxed',
    checkout: {
      path: '/operator/farmslot',
      branch: 'feat/copilot',
      head: 'abc123',
      dirtyFileCount: 0,
      dirtyPaths: [],
    },
    workload: {
      severity: 'normal',
      totals: {
        implementation: 0,
        review: 0,
        reviewRework: 0,
        ciFix: 0,
        fullQa: 0,
        recipe: 0,
        prepare: 0,
        devServer: 0,
        copilot: 1,
        total: 1,
      },
      hosts: [],
      policy: {
        singleton: true,
        automaticCancellation: false,
        automaticDispatch: false,
        automaticFanOut: false,
      },
    },
    lastDelivery: { id: 'delivery-1', state: 'accepted', requestedAt: 'now' },
    updatedAt: 'now',
    dangerousLaunch: {
      fingerprint: 'fingerprint',
      typedPhrase: 'ENABLE DANGEROUS CO-PILOT',
      warning: 'same-user access warning',
      checkout: '/operator/farmslot',
      branch: 'feat/copilot',
      head: 'abc123',
      dirtyFileCount: 0,
      runner: 'cursor',
      model: 'test-model',
      safetyTier: 'dangerous',
    },
  };
  const status: CopilotStatusResult = { session };
  const dangerousStart: CopilotStartParams = {
    runner: session.runner,
    model: session.model,
    safetyTier: 'dangerous',
    confirmation: {
      fingerprint: session.dangerousLaunch.fingerprint,
      typedPhrase: session.dangerousLaunch.typedPhrase,
      warningAcknowledged: true,
    },
  };
  const send: ChatSendResult = { messageId: 'message-1', delivery: session.lastDelivery };
  const abort: ChatAbortResult = { ok: true };
  assert.equal(status.session.runtimeId, 'gateway-copilot');
  assert.equal(dangerousStart.confirmation?.fingerprint, 'fingerprint');
  assert.equal(send.delivery?.state, 'accepted');
  assert.equal(abort.ok, true);
});
