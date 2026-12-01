import assert from 'node:assert/strict';
import test from 'node:test';

import type { CopilotRuntimeSession } from '@farmslot/protocol';

import { copilotLiveStatusPill, copilotStatusLine } from './copilot-status';

// A cold start with the gateway down must not read "Finding Co-Pilot…" forever.
test('offline, Co-Pilot shows its saved status or nothing, never a read that cannot happen', () => {
  const saved: Pick<CopilotRuntimeSession, 'status'> = { status: 'running' };
  assert.equal(copilotStatusLine(null, false, true), '');
  assert.equal(copilotStatusLine(saved, false, false), 'Co-Pilot is running');
  assert.equal(copilotStatusLine(null, true, true), 'Finding Co-Pilot…');
  assert.equal(copilotStatusLine(null, true, false), 'Co-Pilot unavailable');
});

test('live status pill surfaces active fallback and skipped or degraded provider status', () => {
  assert.equal(copilotLiveStatusPill(null), null);
  assert.equal(copilotLiveStatusPill({ status: 'running' }), null);
  assert.deepEqual(
    copilotLiveStatusPill({
      status: 'running',
      activeFallback: { runner: 'codex', model: 'gpt-6-astra' },
    }),
    { tone: 'warn', text: 'Fallback: codex/gpt-6-astra' },
  );
  assert.deepEqual(
    copilotLiveStatusPill({
      status: 'stopped',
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
      providerStatus: {
        reachable: false,
        reason: 'localsparks timeout',
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    { tone: 'warn', text: 'Provider offline · localsparks timeout' },
  );
});
