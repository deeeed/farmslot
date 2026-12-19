import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  accountInspectionForHost,
  FLEET_SUBSCRIPTION_RUNNERS,
  getRunnerStatusProvider,
  listRunnerFailoverCandidates,
  mapAntigravityObservationToSubscription,
  resolveRunnerAccountForDispatch,
} from './status-provider.js';
import { makeVars } from './test-fixtures.js';

describe('RunnerStatusProvider subscription + bind surface', () => {
  it('manual inspection targets the host and copies only directory overrides', () => {
    const vars = makeVars({
      host: 'remote.example',
      machine: 'remote',
      sshTarget: 'operator@remote.example',
      machineEnv: {
        PI_CODING_AGENT_DIR: '/home/operator/pi company',
        ANTHROPIC_API_KEY: 'PRIVATE-SENTINEL',
      },
    });
    const inspection = accountInspectionForHost(vars, {
      command: 'pi auth check --provider anthropic --json --no-refresh',
      description: 'Pi readiness',
    });
    assert.match(inspection.command, /^ssh -o ConnectTimeout=10 'operator@remote.example' /);
    assert.ok(inspection.command.includes('PI_CODING_AGENT_DIR'));
    assert.ok(!inspection.command.includes('PRIVATE-SENTINEL'));
    assert.ok(!inspection.command.includes('ANTHROPIC_API_KEY'));
    assert.ok(
      !accountInspectionForHost(makeVars({ host: 'localhost' }), {
        command: 'claude auth status --json',
        description: 'Claude identity',
      }).command.startsWith('ssh'),
    );
  });
  it('exposes bind only for codex among fleet runners', () => {
    assert.equal(getRunnerStatusProvider('codex')?.supportsAccountBinding, true);
    assert.equal(getRunnerStatusProvider('claude')?.supportsAccountBinding, false);
    assert.equal(getRunnerStatusProvider('grok')?.supportsAccountBinding, false);
    assert.equal(getRunnerStatusProvider('cursor')?.supportsAccountBinding, false);
    assert.equal(getRunnerStatusProvider('unknown-runner'), null);
  });

  it('fleet inventory includes single and multi-provider runners', () => {
    assert.deepEqual(
      [...FLEET_SUBSCRIPTION_RUNNERS],
      ['codex', 'claude', 'grok', 'cursor', 'pi', 'opencode', 'antigravity'],
    );
  });

  it('codex buildAccountBindSpec stamps launch label without inventing auth path', () => {
    const provider = getRunnerStatusProvider('codex');
    assert.ok(provider?.buildAccountBindSpec);
    const bind = provider!.buildAccountBindSpec!({
      label: 'codex-a',
      provider: 'codex',
      authPath: '/tmp/homes/a/auth.json',
      ambient: false,
    });
    assert.equal(bind.accountLabel, 'codex-a');
    assert.equal(bind.launchAccountLabel, 'codex-a');
    assert.equal(bind.authPath, '/tmp/homes/a/auth.json');
  });

  it('resolveRunnerAccountForDispatch is a no-op for non-bind runners', async () => {
    const vars = makeVars({ host: 'localhost', machine: 'runner-local' });
    for (const runnerId of ['claude', 'grok', 'cursor'] as const) {
      const result = await resolveRunnerAccountForDispatch({
        vars,
        runnerId,
        slotId: 'macwork-ff-1',
      });
      assert.equal(result, null, `expected null for ${runnerId}`);
    }
  });

  it('listRunnerFailoverCandidates is empty when bind is unsupported', async () => {
    const vars = makeVars({ host: 'localhost', machine: 'runner-local' });
    assert.deepEqual(await listRunnerFailoverCandidates({ vars, runnerId: 'claude' }), []);
    assert.deepEqual(await listRunnerFailoverCandidates({ vars, runnerId: 'grok' }), []);
  });

  it('codex resolveAccountForSlot + listFailoverCandidates work via status provider', async () => {
    const provider = getRunnerStatusProvider('codex');
    assert.ok(provider?.resolveAccountForSlot);
    assert.ok(provider?.listFailoverCandidates);
    const vars = makeVars({ host: 'localhost', machine: 'runner-local' });
    // No forced label + no config → ambient (fail-open for single-seat hosts).
    const account = await provider!.resolveAccountForSlot!(vars, {
      slotId: 'macwork-ff-1',
    });
    assert.equal(account.provider, 'codex');
    assert.ok(account.label);
    assert.equal(typeof account.authPath, 'string');

    const candidates = await provider!.listFailoverCandidates!(vars, { exclude: [] });
    assert.ok(Array.isArray(candidates));
    assert.ok(candidates.length >= 1);
    assert.ok(candidates.includes(account.label) || candidates.includes('ambient'));
  });

  it('resolveRunnerAccountForDispatch returns bind spec for codex', async () => {
    const vars = makeVars({ host: 'localhost', machine: 'runner-local' });
    const result = await resolveRunnerAccountForDispatch({
      vars,
      runnerId: 'codex',
      slotId: 'macwork-ff-1',
    });
    assert.ok(result);
    assert.equal(result!.bind.accountLabel, result!.account.label);
    assert.equal(result!.bind.launchAccountLabel, result!.account.label);
  });

  it('getActiveSubscription reports supportsAccountBinding flag per runner', async () => {
    const vars = makeVars({ host: 'localhost', machine: 'runner-local' });
    const codex = await getRunnerStatusProvider('codex')!.getActiveSubscription(vars, {
      machineId: 'runner-local',
    });
    assert.equal(codex.runner, 'codex');
    assert.equal(codex.supportsAccountBinding, true);
    assert.ok(
      ['farmslot-bind', 'active-profile', 'ambient', 'error', 'codexbar', 'codex-auth'].includes(
        codex.source,
      ),
      `unexpected codex source ${codex.source}`,
    );

    const claude = await getRunnerStatusProvider('claude')!.getActiveSubscription(vars);
    assert.equal(claude.supportsAccountBinding, false);
    // Prefer claude auth status when available; else codexbar / fail-open.
    assert.ok(
      ['claude-auth', 'codexbar', 'unsupported', 'error', 'ambient'].includes(claude.source),
      `unexpected claude source ${claude.source}`,
    );
  });

  it('claude getActiveSubscription surfaces email from claude auth status when available', async () => {
    const vars = makeVars({ host: 'localhost', machine: 'runner-local', claudePath: 'claude' });
    const claude = await getRunnerStatusProvider('claude')!.getActiveSubscription(vars);
    // On this operator host claude is logged in — email must not stay null when auth works.
    if (claude.source === 'claude-auth') {
      assert.ok(claude.accountEmail?.includes('@'), `expected email, got ${claude.accountEmail}`);
      assert.ok(claude.loginMethod, 'expected plan/method from auth status');
    }
  });

  it('grok getActiveSubscription surfaces email from ~/.grok/auth.json when available', async () => {
    const vars = makeVars({ host: 'localhost', machine: 'runner-local' });
    const grok = await getRunnerStatusProvider('grok')!.getActiveSubscription(vars);
    if (grok.source === 'grok-auth') {
      assert.ok(grok.accountEmail?.includes('@'), `expected email, got ${grok.accountEmail}`);
      assert.match(String(grok.loginMethod), /grok\.com/);
    }
  });

  it('codex getActiveSubscription fills email from auth.json when codexbar lacks it', async () => {
    const vars = makeVars({ host: 'localhost', machine: 'runner-local' });
    const codex = await getRunnerStatusProvider('codex')!.getActiveSubscription(vars);
    // Either codexbar or native auth should yield identity on this host.
    if (codex.accountEmail) {
      assert.ok(codex.accountEmail.includes('@'));
    }
  });

  it('cursor getActiveSubscription surfaces email from cursor-agent status when available', async () => {
    const vars = makeVars({
      host: 'localhost',
      machine: 'runner-local',
      cursorPath: 'cursor-agent',
    });
    const cursor = await getRunnerStatusProvider('cursor')!.getActiveSubscription(vars);
    if (cursor.source === 'cursor-auth' || cursor.accountEmail) {
      assert.ok(cursor.accountEmail?.includes('@'), `expected email, got ${cursor.accountEmail}`);
    }
  });
});

describe('Antigravity subscription quota', () => {
  const observation = {
    runner: 'antigravity',
    installed: true,
    version: '1.6.1',
    login: 'authenticated' as const,
    mode: 'unknown' as const,
    identityQuality: 'unavailable' as const,
    observedAt: '2026-12-19T03:50:00.000Z',
  };
  const window = (group: string, kind: 'primary' | 'secondary', remaining: number) => ({
    kind,
    usedPercent: null,
    remainingPercent: remaining,
    resetsAt: kind === 'secondary' ? '2026-12-19T23:48:22.000Z' : null,
    windowMinutes: kind === 'primary' ? 300 : 10080,
    group,
  });

  it('carries Gemini and Claude/GPT windows and reports the tightest one in legacy fields', () => {
    const windows = [
      window('Gemini Models', 'secondary', 11.7),
      window('Gemini Models', 'primary', 85),
      window('Claude and GPT models', 'secondary', 100),
      window('Claude and GPT models', 'primary', 100),
    ];
    const sub = mapAntigravityObservationToSubscription({
      ...observation,
      quota: { windows, source: 'native-rpc', observedAt: observation.observedAt },
    });
    assert.deepEqual(sub.windows, windows);
    assert.equal(sub.remainingPercent, 11.7);
    assert.equal(sub.resetsAt, '2026-12-19T23:48:22.000Z');
    assert.deepEqual(sub.outcome, { identity: 'observed', quota: 'observed' });
  });

  it('keeps the login and reports quota absent when agy has no usage command', () => {
    const sub = mapAntigravityObservationToSubscription(observation);
    assert.equal(sub.windows, undefined);
    assert.equal(sub.remainingPercent, null);
    assert.equal(sub.loginMethod, 'agy 1.6.1');
    assert.deepEqual(sub.outcome, { identity: 'observed', quota: 'absent' });
    const unsupported = mapAntigravityObservationToSubscription({
      ...observation,
      quotaError: 'unsupported',
    });
    assert.deepEqual(unsupported.outcome, { identity: 'observed', quota: 'absent' });
  });

  it('marks a failed usage read as a failed quota so the last sample is kept', () => {
    const sub = mapAntigravityObservationToSubscription({
      ...observation,
      quotaError: 'read-failed',
    });
    assert.equal(sub.windows, undefined);
    assert.deepEqual(sub.outcome, { identity: 'observed', quota: 'failed' });
  });
});
