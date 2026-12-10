import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyContextTooLargeError,
  CONTEXT_TOO_LARGE_ERROR_CODE,
  contextTooLargeDecisionActions,
  detectNativeSnapshotContextTooLarge,
  formatDecisionTypeLabel,
  FRESH_SESSION_REPLAY_ACTION,
  MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '../src/index.js';

function makeSessionInfo(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'session-1',
    generation: 'gen-1',
    executionNodeId: 'local',
    ownerPrincipalId: 'owner',
    runner: 'pi',
    nativeSessionId: 'native-1',
    accountContextId: 'account-1',
    cwd: '/fixture',
    executable: 'pi',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    processPid: 4242,
    hostPid: process.pid,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: false,
      questions: false,
      interrupt: true,
      resume: true,
    },
    ...overrides,
  };
}

function makeEvent(overrides: Partial<NativeSessionEvent> = {}): NativeSessionEvent {
  return {
    sessionId: 'session-1',
    sequence: 1,
    generation: 'gen-1',
    at: '2026-12-10T01:00:00.000Z',
    type: 'error',
    ...overrides,
  };
}

test('classifyContextTooLargeError recognizes provider 413 and payload-too-large errors across formats', () => {
  const positiveCases = [
    { text: '413 ContentTooLarge' },
    { text: '413 ContentTooLarge: request body exceeds provider limit' },
    {
      text: 'API Error: 413 {"type":"error","error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
    },
    { text: 'Request entity too large' },
    { text: '413 Request Entity Too Large' },
    { text: 'HTTP 413: Payload too large' },
    { text: 'HTTP/1.1 413 Payload Too Large' },
    { text: 'status_code: 413' },
    { text: 'Request body is too large for this endpoint' },
    { text: 'ACP request failed (-32603): 413 Request Entity Too Large' },
    { data: { httpStatusCode: 413 }, text: 'Request failed' },
    { data: { status_code: 413 } },
    { data: { error: { type: 'request_too_large', message: 'Too large' } } },
    { data: { error: { code: 'ContentTooLarge', message: 'Oversized image' } } },
    { data: { error: { code: -32603, message: 'failed', data: { httpStatusCode: 413 } } } },
    { data: { error: { codexErrorInfo: { httpStatusCode: 413 } }, message: 'Upstream rejected' } },
    { data: { errors: [{ code: 'payload_too_large', message: 'Payload limit exceeded' }] } },
    { errorCode: CONTEXT_TOO_LARGE_ERROR_CODE, text: 'Session exceeded limit' },
  ];

  for (const input of positiveCases) {
    const result = classifyContextTooLargeError(input);
    assert.ok(result, `expected match for ${JSON.stringify(input)}`);
    assert.equal(result.code, CONTEXT_TOO_LARGE_ERROR_CODE);
    assert.ok(result.detail.length > 0);
  }
});

test('classifyContextTooLargeError does not misclassify unrelated errors or incidental 413 digits', () => {
  const negativeCases = [
    { text: '429 Too Many Requests', data: { httpStatusCode: 429 } },
    { text: '503 Service Unavailable', data: { httpStatusCode: 503 } },
    { text: '401 Unauthorized', data: { httpStatusCode: 401 } },
    { text: 'SyntaxError on line 413 of src/index.ts' },
    { text: 'Failed to connect to port 413' },
    { text: 'Request timed out after 413ms' },
    { text: '413 tests failed in suite' },
    { text: 'File not found: report-413.json' },
    { data: { error: { type: 'rate_limit_error', message: 'Too many requests' } } },
    {},
  ];

  for (const input of negativeCases) {
    assert.equal(
      classifyContextTooLargeError(input),
      undefined,
      `expected no match for ${JSON.stringify(input)}`,
    );
  }
});

test('detectNativeSnapshotContextTooLarge prefers standardized session.errorCode and supports legacy event fallback', () => {
  const fromSessionCode = detectNativeSnapshotContextTooLarge({
    session: makeSessionInfo({
      errorCode: CONTEXT_TOO_LARGE_ERROR_CODE,
      error: '413 ContentTooLarge: oversized screenshot',
    }),
    events: [
      makeEvent({
        type: 'turn.completed',
        status: 'failed',
        errorCode: CONTEXT_TOO_LARGE_ERROR_CODE,
        at: '2026-12-10T01:02:03.000Z',
      }),
    ],
  });
  assert.deepEqual(fromSessionCode, {
    code: CONTEXT_TOO_LARGE_ERROR_CODE,
    detail: '413 ContentTooLarge: oversized screenshot',
    observedAt: Date.parse('2026-12-10T01:02:03.000Z'),
  });

  // Older host without session.errorCode still triggers via failed turn/error event.
  const fromLegacyEvent = detectNativeSnapshotContextTooLarge({
    session: makeSessionInfo({ state: 'idle' }),
    events: [
      makeEvent({
        sequence: 1,
        type: 'turn.started',
        at: '2026-12-10T01:00:00.000Z',
      }),
      makeEvent({
        sequence: 2,
        type: 'error',
        text: '413 Request Entity Too Large',
        at: '2026-12-10T01:00:05.000Z',
      }),
      makeEvent({
        sequence: 3,
        type: 'turn.completed',
        status: 'failed',
        at: '2026-12-10T01:00:06.000Z',
      }),
    ],
  });
  assert.deepEqual(fromLegacyEvent, {
    code: CONTEXT_TOO_LARGE_ERROR_CODE,
    detail: '413 Request Entity Too Large',
    observedAt: Date.parse('2026-12-10T01:00:05.000Z'),
  });

  // A subsequent completed turn clears legacy event detection.
  const clearedAfterSuccess = detectNativeSnapshotContextTooLarge({
    session: makeSessionInfo({ state: 'idle' }),
    events: [
      makeEvent({ sequence: 1, type: 'error', text: '413 ContentTooLarge' }),
      makeEvent({ sequence: 2, type: 'turn.completed', status: 'failed' }),
      makeEvent({ sequence: 3, type: 'turn.started' }),
      makeEvent({ sequence: 4, type: 'turn.completed', status: 'completed' }),
    ],
  });
  assert.equal(clearedAfterSuccess, undefined);
});

test('contextTooLargeDecisionActions and formatDecisionTypeLabel expose clean operator metadata', () => {
  const actions = contextTooLargeDecisionActions();
  assert.deepEqual(
    actions.map((a) => a.id),
    [FRESH_SESSION_REPLAY_ACTION, 'abort'],
  );
  assert.equal(actions[0]?.style, 'primary');
  assert.equal(actions[1]?.style, 'danger');
  assert.equal(
    formatDecisionTypeLabel(MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE),
    'Context too large',
  );
});
