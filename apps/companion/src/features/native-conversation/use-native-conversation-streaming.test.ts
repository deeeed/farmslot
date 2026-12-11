import assert from 'node:assert/strict';
import test from 'node:test';
import { URL } from 'node:url';

import {
  Methods,
  nativeMultimodalCapabilities,
  type NativeSessionTargetParams,
} from '@farmslot/protocol';
import {
  nativeHistoryParams,
  nativeObservationQuery,
  nativeTimelineRows,
  nativeWork,
  resourceQuery,
} from '@farmslot/protocol/client-cache';

import { mountHook } from '../../hooks/hook-harness.fixtures';
import { nativeStableEvents } from '../../lib/native-conversation';
import type {
  NativeWorkerViewSelection,
  NativeWorkerViewTarget,
} from '../../lib/native-worker-target';
import { canOpenNativeConversation } from '../../lib/workspace-access';

import type {
  ConversationConnectionContext,
  ConversationSharedRefs,
} from './native-conversation-controller.types';
import * as controllerHelpers from './native-conversation-controller-helpers';
import type { UseNativeConversationStreamingInput } from './use-native-conversation-streaming';

test('useNativeConversationStreaming keeps worker historyTarget stable across fresh params literals', () => {
  const observedTargets: Array<NativeSessionTargetParams | undefined> = [];
  const runData = { run: { id: 'run-42', status: 'running' } };

  const hook = mountHook<[UseNativeConversationStreamingInput]>(
    new URL('./use-native-conversation-streaming.ts', import.meta.url),
    'useNativeConversationStreaming',
    {
      '@farmslot/protocol': { Methods, nativeMultimodalCapabilities },
      '@farmslot/protocol/client-cache': {
        nativeHistoryParams,
        nativeObservationQuery,
        nativeTimelineRows,
        nativeWork,
        resourceQuery,
      },
      '../../hooks/useNativeConversation': {
        useNativeConversation: (target?: NativeSessionTargetParams) => {
          observedTargets.push(target);
          return { status: 'ready', data: undefined };
        },
      },
      '../../hooks/useResourceQuery': {
        useResourceQuery: (query?: { method?: string }) =>
          query?.method === Methods.RUN_GET
            ? { status: 'ready', data: runData }
            : { status: 'loading' },
      },
      '../../lib/connection-authority': {
        currentFarmConnection: () => () => true,
      },
      '../../lib/native-conversation': { nativeStableEvents },
      '../../lib/native-run-progress': {
        buildCompanionNativeRunProgress: () => null,
        companionRunProgressTarget: () => undefined,
        selectMatchingCompanionTaskProgress: () => undefined,
      },
      '../../lib/native-streaming-ui': {
        projectNativeTimeline: () => [],
      },
      '../../lib/native-worker-target': {
        nativeWorkerForAction: () => undefined,
        nativeWorkerViewControl: () => undefined,
        // Mirrors real nativeWorkerViewForRun returning a fresh object whenever called.
        nativeWorkerViewForRun: (
          _run: unknown,
          selection: NativeWorkerViewSelection,
        ): NativeWorkerViewTarget => ({
          runId: selection.runId,
          contextId: selection.contextId ?? 'ctx-1',
          label: 'Worker #1',
          readOnly: false,
          binding: {
            sessionId: selection.sessionId ?? 'sess-1',
            executionNodeId: selection.executionNodeId,
            ownerPrincipalId: 'owner-1',
            commandId: 'cmd-1',
            generation: selection.generation,
            leaseId: selection.leaseId ?? 'lease-9',
          },
        }),
      },
      '../../lib/resource-cache': {
        getResourceCache: () => undefined,
        getResourceNativeOwnerId: () => 'owner-1',
      },
      '../../lib/resource-read-status': {
        savedForDisplay: () => false,
        visibleReadError: () => undefined,
      },
      '../../lib/workspace-access': { canOpenNativeConversation },
      '../../store/connection': {
        useConnectionStore: { getState: () => ({ status: 'connected' }) },
      },
      './native-conversation-controller-helpers': controllerHelpers,
      './native-conversation-controller.types': {
        NO_COMMANDS: [],
        NO_EVENTS: [],
        errorMessage: (cause: unknown) => String(cause),
      },
    },
  );

  const conn: ConversationConnectionContext = {
    client: null,
    connection: 'connected',
    heldConnected: true,
    profile: 'profile-1',
    gatewayUrl: 'ws://127.0.0.1:7917',
    principalId: 'owner-1',
    access: 'farm',
    authorityEpoch: 1,
    generation: 1,
  };
  const refs: ConversationSharedRefs = {
    alive: { current: true },
    mutation: { current: false },
    currentStorageKey: { current: 'k1' },
    refreshRef: { current: async () => undefined },
  };
  const setError = () => undefined;

  const first = hook.render({
    params: {
      sessionId: 'sess-1',
      runId: 'run-42',
      contextId: 'ctx-1',
      leaseId: 'lease-9',
      generation: 'gen-1',
    },
    conn,
    focused: true,
    node: 'local',
    storageKey: 'k1',
    refs,
    setError,
  }) as {
    selection: NativeWorkerViewSelection;
    worker: NativeWorkerViewTarget | undefined;
    historyTarget: NativeSessionTargetParams | undefined;
  };

  // Fresh inline params object with identical primitive values (e.g. setDraft re-render).
  const second = hook.render({
    params: {
      sessionId: 'sess-1',
      runId: 'run-42',
      contextId: 'ctx-1',
      leaseId: 'lease-9',
      generation: 'gen-1',
    },
    conn,
    focused: true,
    node: 'local',
    storageKey: 'k1',
    refs,
    setError,
  }) as {
    selection: NativeWorkerViewSelection;
    worker: NativeWorkerViewTarget | undefined;
    historyTarget: NativeSessionTargetParams | undefined;
  };

  assert.ok(observedTargets[0]);
  assert.equal(observedTargets[1], observedTargets[0]);
  assert.equal(second.selection, first.selection);
  assert.equal(second.worker, first.worker);
  assert.equal(second.historyTarget, first.historyTarget);

  // Changing a primitive field updates selection and target as expected.
  const third = hook.render({
    params: {
      sessionId: 'sess-1',
      runId: 'run-42',
      contextId: 'ctx-1',
      leaseId: 'lease-10',
      generation: 'gen-1',
    },
    conn,
    focused: true,
    node: 'local',
    storageKey: 'k1',
    refs,
    setError,
  }) as {
    selection: NativeWorkerViewSelection;
    worker: NativeWorkerViewTarget | undefined;
    historyTarget: NativeSessionTargetParams | undefined;
  };

  assert.notEqual(third.selection, first.selection);
  assert.notEqual(third.historyTarget, first.historyTarget);
  assert.equal(third.historyTarget?.worker?.leaseId, 'lease-10');
});
