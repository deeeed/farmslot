import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { snapshotSession } from './manager/conversation-view.js';

test('a saved session of a runner that was removed is readable and not resumable', () => {
  const info: NativeSessionInfo = {
    id: 'saved',
    generation: 'gen-1',
    executionNodeId: 'local',
    ownerPrincipalId: 'owner',
    runner: 'claude-acp',
    nativeSessionId: 'native-1',
    accountContextId: 'account-1',
    cwd: '/fixture',
    executable: 'claude-agent-acp',
    version: '0.101.0',
    mode: 'default',
    accountMode: 'native',
    state: 'closed',
    hostPid: process.pid,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
  const saved = snapshotSession({ info });
  assert.equal(saved.runner, 'claude-acp');
  assert.equal(saved.capabilities.resume, false);
  assert.match(saved.capabilities.resumeUnavailableReason ?? '', /cannot run claude-acp/);
  const codex = snapshotSession({ info: { ...info, runner: 'codex' } });
  assert.equal(codex.capabilities.resume, true);
});
