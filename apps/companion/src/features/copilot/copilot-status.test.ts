import assert from 'node:assert/strict';
import test from 'node:test';

import type { CopilotRuntimeSession } from '@farmslot/protocol';

import { copilotLiveStatusPill, copilotStatusLine, copilotTerminalNotice } from './copilot-status';

// A cold start with the gateway down must not read "Finding Co-Pilot…" forever.
test('offline, Co-Pilot shows its saved status or nothing, never a read that cannot happen', () => {
  const saved: Pick<CopilotRuntimeSession, 'status'> = { status: 'running' };
  assert.equal(copilotStatusLine(null, false, true), '');
  assert.equal(copilotStatusLine(saved, false, false), 'Co-Pilot is running');
  assert.equal(copilotStatusLine(null, true, true), 'Finding Co-Pilot…');
  assert.equal(copilotStatusLine(null, true, false), 'Co-Pilot unavailable');
});

test('live status pill gates Fallback on active states and Skipped on actual autostart-skip outcomes', () => {
  assert.equal(copilotLiveStatusPill(null), null);
  assert.equal(copilotLiveStatusPill({ status: 'running', autostart: false }), null);

  for (const status of ['running', 'starting'] as const) {
    assert.deepEqual(
      copilotLiveStatusPill({
        status,
        autostart: true,
        activeFallback: { runner: 'codex', model: 'gpt-6-astra' },
      }),
      { tone: 'warn', text: 'Fallback: codex/gpt-6-astra' },
    );
  }

  // Stopped session with stale activeFallback must NOT show a live Fallback badge.
  assert.equal(
    copilotLiveStatusPill({
      status: 'stopped',
      autostart: true,
      unavailablePolicy: 'fallback',
      terminalReason: 'operator-requested',
      activeFallback: { runner: 'codex', model: 'gpt-6-astra' },
      providerStatus: {
        reachable: false,
        reason: 'Sparks offline',
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    null,
  );

  // Manual stopped session (autostart: false) with failed probe must NOT show Skipped.
  assert.equal(
    copilotLiveStatusPill({
      status: 'stopped',
      autostart: false,
      unavailablePolicy: 'skip',
      terminalReason: 'not-started',
      providerStatus: {
        reachable: false,
        reason: 'Sparks in Studio mode',
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    null,
  );

  assert.deepEqual(
    copilotLiveStatusPill({
      status: 'stopped',
      autostart: true,
      unavailablePolicy: 'skip',
      terminalReason: 'provider-unavailable: Sparks in Studio mode',
      providerStatus: {
        reachable: false,
        reason: 'Sparks in Studio mode',
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    { tone: 'error', text: 'Skipped · Sparks in Studio mode' },
  );
  assert.deepEqual(
    copilotLiveStatusPill({
      status: 'failed',
      autostart: true,
      providerStatus: {
        reachable: false,
        reason: 'localsparks timeout',
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    { tone: 'warn', text: 'Provider offline · localsparks timeout' },
  );
});

test('copilotTerminalNotice surfaces terminalReason for failed, ambiguous, and stopped states only', () => {
  assert.equal(copilotTerminalNotice(null), null);
  assert.equal(copilotTerminalNotice({ status: 'failed', terminalReason: '   ' }), null);
  assert.equal(copilotTerminalNotice({ status: 'running', terminalReason: 'stale reason' }), null);
  assert.equal(copilotTerminalNotice({ status: 'starting', terminalReason: 'stale reason' }), null);
  assert.equal(
    copilotTerminalNotice({ status: 'reconnecting', terminalReason: 'reconnecting' }),
    null,
  );
  assert.equal(copilotTerminalNotice({ status: 'stopping', terminalReason: 'stopping' }), null);

  assert.deepEqual(
    copilotTerminalNotice({
      status: 'failed',
      terminalReason:
        '  This Co-Pilot was resumed from another native view. Stop it before starting another.  ',
    }),
    {
      tone: 'error',
      title: 'Co-Pilot failed',
      reason:
        'This Co-Pilot was resumed from another native view. Stop it before starting another.',
    },
  );
  assert.deepEqual(
    copilotTerminalNotice({
      status: 'ambiguous',
      terminalReason: 'Multiple Co-Pilot sessions found',
    }),
    {
      tone: 'warn',
      title: 'Co-Pilot state ambiguous',
      reason: 'Multiple Co-Pilot sessions found',
    },
  );
  assert.deepEqual(
    copilotTerminalNotice({
      status: 'stopped',
      terminalReason: 'operator-requested',
    }),
    {
      tone: 'muted',
      title: 'Co-Pilot stopped',
      reason: 'operator-requested',
    },
  );
});
