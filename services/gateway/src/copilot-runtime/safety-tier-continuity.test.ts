import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assertValidNativeRouteParams } from '../methods/native-session.js';

import { COPILOT_DANGEROUS_TYPED_PHRASE } from './authorization.js';
import { FakeCopilotNative, testCheckout, testController } from './test-helpers.js';

test('copilot.start({}) preserves dangerous tier across stop and controller restart when autostartSafetyTier is dangerous and attestation matches', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-tier-preserve-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  const { controller } = testController({ home, checkout: home, native });

  const configured = await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'dangerous',
  });
  assert.equal(configured.session.autostartSafetyTier, 'dangerous');

  const confirmed = await controller.start({
    safetyTier: 'dangerous',
    confirmation: {
      fingerprint: configured.session.dangerousLaunch.fingerprint,
      typedPhrase: configured.session.dangerousLaunch.typedPhrase,
      warningAcknowledged: true,
    },
  });
  assert.equal(confirmed.session.safetyTier, 'dangerous');
  assert.equal(native.requests[0].params.approvalMode, 'bypass');

  await controller.stop({ reason: 'operator-restart' });
  await controller.dispose();

  // Recreate controller from persisted session store (simulates gateway restart).
  const restarted = testController({ home, checkout: home, native }).controller;
  const relaunched = await restarted.start({});
  assert.equal(relaunched.session.safetyTier, 'dangerous');
  assert.equal(native.requests[1].params.approvalMode, 'bypass');
  await restarted.stop({ reason: 'test-done' });
});

test('copilot.start({}) stays sandboxed when no prior attestation exists even if autostartSafetyTier is dangerous', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-tier-no-attest-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  const { controller } = testController({ home, checkout: home, native });

  await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'dangerous',
  });

  // Never silently escalates manual start without prior operator confirmation attestation.
  const started = await controller.start({});
  assert.equal(started.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[0].params.approvalMode, 'ask');
  await controller.stop({ reason: 'test-done' });
});

test('copilot.start({}) stays sandboxed when checkout or model changes after prior attestation', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-tier-changed-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  let checkoutState = testCheckout(home);
  const { controller } = testController({
    home,
    checkout: home,
    native,
    inspectCheckout: async () => ({ ...checkoutState }),
  });

  const configured = await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'dangerous',
  });
  await controller.start({
    safetyTier: 'dangerous',
    confirmation: {
      fingerprint: configured.session.dangerousLaunch.fingerprint,
      typedPhrase: configured.session.dangerousLaunch.typedPhrase,
      warningAcknowledged: true,
    },
  });
  await controller.stop({ reason: 'before-checkout-change' });

  // Checkout commit moved -> prior attestation fingerprint no longer matches.
  checkoutState = {
    ...checkoutState,
    head: 'fedcba9876543210fedcba9876543210fedcba98',
  };
  const afterCheckoutMove = await controller.start({});
  assert.equal(afterCheckoutMove.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[1].params.approvalMode, 'ask');
  await controller.stop({ reason: 'before-model-change' });

  // Re-attest on the new checkout, then change model -> fingerprint no longer matches.
  const refreshedStatus = await controller.status();
  await controller.start({
    safetyTier: 'dangerous',
    confirmation: {
      fingerprint: refreshedStatus.session.dangerousLaunch.fingerprint,
      typedPhrase: refreshedStatus.session.dangerousLaunch.typedPhrase,
      warningAcknowledged: true,
    },
  });
  await controller.stop({ reason: 'before-model-switch' });

  const afterModelChange = await controller.start({ model: 'gpt-5.6-sol' });
  assert.equal(afterModelChange.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[3].params.approvalMode, 'ask');
  await controller.stop({ reason: 'test-done' });
});

test('copilot.start({ safetyTier: sandboxed }) explicitly downgrades to sandboxed and clears prior attestation', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-tier-downgrade-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  const { controller } = testController({ home, checkout: home, native });

  const configured = await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'dangerous',
  });
  await controller.start({
    safetyTier: 'dangerous',
    confirmation: {
      fingerprint: configured.session.dangerousLaunch.fingerprint,
      typedPhrase: configured.session.dangerousLaunch.typedPhrase,
      warningAcknowledged: true,
    },
  });
  await controller.stop({ reason: 'operator-downgrade' });

  const downgraded = await controller.start({ safetyTier: 'sandboxed' });
  assert.equal(downgraded.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[1].params.approvalMode, 'ask');
  await controller.stop({ reason: 'after-downgrade' });

  // A subsequent omitted-tier start stays sandboxed rather than silently re-escalating.
  const next = await controller.start({});
  assert.equal(next.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[2].params.approvalMode, 'ask');
  await controller.stop({ reason: 'test-done' });
});

test('copilot.start({}) stays sandboxed when dirty path set changes even with identical count and HEAD', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-tier-dirty-paths-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  let checkoutState = testCheckout(home);
  const { controller } = testController({
    home,
    checkout: home,
    native,
    inspectCheckout: async () => ({ ...checkoutState }),
  });

  const configured = await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'dangerous',
  });
  await controller.start({
    safetyTier: 'dangerous',
    confirmation: {
      fingerprint: configured.session.dangerousLaunch.fingerprint,
      typedPhrase: configured.session.dangerousLaunch.typedPhrase,
      warningAcknowledged: true,
    },
  });
  await controller.stop({ reason: 'before-dirty-swap' });

  // Same dirtyFileCount (1) and same HEAD, but a different dirty file.
  checkoutState = {
    ...checkoutState,
    dirtyFileCount: 1,
    dirtyPaths: ['different-file.txt'],
  };
  const relaunched = await controller.start({});
  assert.equal(relaunched.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[1].params.approvalMode, 'ask');
  await controller.stop({ reason: 'test-done' });
});

test('lost authority during provider preflight does not persist reusable dangerous attestation', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-tier-reauth-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  let allowAuthorize = true;
  const { controller } = testController({
    home,
    checkout: home,
    native,
    probeProvider: async () => {
      // Simulate caller losing admin authorization while provider probe is in flight.
      allowAuthorize = false;
      return { reachable: true };
    },
  });

  const configured = await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'dangerous',
  });
  await assert.rejects(
    controller.start(
      {
        safetyTier: 'dangerous',
        confirmation: {
          fingerprint: configured.session.dangerousLaunch.fingerprint,
          typedPhrase: configured.session.dangerousLaunch.typedPhrase,
          warningAcknowledged: true,
        },
      },
      () => {
        if (!allowAuthorize) throw new Error('Caller authorization revoked');
      },
    ),
    /Caller authorization revoked/,
  );
  assert.equal(native.launches, 0);

  // Even after authorization returns, the denied start must NOT have persisted approval.
  allowAuthorize = true;
  const later = await controller.start({});
  assert.equal(later.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[0].params.approvalMode, 'ask');
  await controller.stop({ reason: 'test-done' });
});

test('checkout change during provider preflight invalidates reusable dangerous approval', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-tier-probe-race-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  let checkoutState = testCheckout(home);
  let mutateDuringProbe = false;
  const { controller } = testController({
    home,
    checkout: home,
    native,
    inspectCheckout: async () => ({ ...checkoutState }),
    probeProvider: async () => {
      if (mutateDuringProbe) {
        checkoutState = {
          ...checkoutState,
          head: '1111111111111111111111111111111111111111',
        };
      }
      return { reachable: true };
    },
  });

  const configured = await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'dangerous',
  });
  await controller.start({
    safetyTier: 'dangerous',
    confirmation: {
      fingerprint: configured.session.dangerousLaunch.fingerprint,
      typedPhrase: configured.session.dangerousLaunch.typedPhrase,
      warningAcknowledged: true,
    },
  });
  await controller.stop({ reason: 'before-probe-race' });

  mutateDuringProbe = true;
  const relaunched = await controller.start({});
  assert.equal(relaunched.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[1].params.approvalMode, 'ask');
  await controller.stop({ reason: 'test-done' });
});

test('lost authority during bootstrap generation does not persist reusable dangerous attestation', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-tier-bootstrap-reauth-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const native = new FakeCopilotNative();
  let allowAuthorize = true;
  let revokeOnBootstrap = true;
  const { controller } = testController({
    home,
    checkout: home,
    native,
    buildBootstrap: async () => {
      if (revokeOnBootstrap) {
        allowAuthorize = false;
        revokeOnBootstrap = false;
      }
      return '# test bootstrap';
    },
  });

  const configured = await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'dangerous',
  });
  await assert.rejects(
    controller.start(
      {
        safetyTier: 'dangerous',
        confirmation: {
          fingerprint: configured.session.dangerousLaunch.fingerprint,
          typedPhrase: configured.session.dangerousLaunch.typedPhrase,
          warningAcknowledged: true,
        },
      },
      () => {
        if (!allowAuthorize) throw new Error('Bootstrap authorization revoked');
      },
    ),
    /Bootstrap authorization revoked/,
  );
  assert.equal(native.launches, 0);
  await controller.stop({ reason: 'clear-denied-reservation' });

  allowAuthorize = true;
  const later = await controller.start({});
  assert.equal(later.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[0].params.approvalMode, 'ask');
  await controller.stop({ reason: 'test-done' });
});

test('FARMSLOT_COPILOT_DANGEROUS_AUTOSTART with autostartSafetyTier dangerous preserves dangerous across start({}) and rotate even when HEAD/dirty move, while explicit sandboxed downgrades', async (t) => {
  const prevEnv = process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART;
  delete process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART;
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-tier-dangerous-env-'));
  const native = new FakeCopilotNative();
  let checkoutState = testCheckout(home);
  const { controller } = testController({
    home,
    checkout: home,
    native,
    inspectCheckout: async () => ({ ...checkoutState }),
  });
  t.after(async () => {
    if (prevEnv === undefined) delete process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART;
    else process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART = prevEnv;
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'dangerous',
  });
  process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART = COPILOT_DANGEROUS_TYPED_PHRASE;

  // Manual omitted-tier start launches dangerous without breaking when git HEAD moves.
  const started = await controller.start({});
  assert.equal(started.session.safetyTier, 'dangerous');
  assert.equal(native.requests[0].params.approvalMode, 'bypass');
  assert.ok(
    native.requests[0].params.safeReadRoots?.includes(path.join(home, 'copilot-runtime')),
    'Co-Pilot ensure passes its runtime bootstrap directory as a safeReadRoot',
  );

  // Move HEAD and dirty files, then manually rotate -> stays dangerous.
  checkoutState = {
    ...checkoutState,
    head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    dirtyFileCount: 2,
    dirtyPaths: ['a.ts', 'b.ts'],
  };
  const rotated = await controller.start({ mode: 'rotate', reason: 'operator-requested' });
  assert.equal(rotated.rotated, true);
  assert.equal(rotated.session.safetyTier, 'dangerous');
  assert.equal(native.requests[1].params.approvalMode, 'bypass');

  // Explicit sandboxed start still downgrades cleanly.
  await controller.stop({ reason: 'before-explicit-sandbox' });
  const sandboxed = await controller.start({ safetyTier: 'sandboxed' });
  assert.equal(sandboxed.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[2].params.approvalMode, 'ask');
  await controller.stop({ reason: 'test-done' });
});

test('manual copilot.start({ mode: rotate }) on an already-running dangerous session preserves dangerous when approval matches and falls back to sandboxed on checkout or model change', async (t) => {
  const prevEnv = process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART;
  delete process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART;
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-tier-manual-rotate-'));
  const native = new FakeCopilotNative();
  let checkoutState = testCheckout(home);
  const { controller } = testController({
    home,
    checkout: home,
    native,
    inspectCheckout: async () => ({ ...checkoutState }),
  });
  t.after(async () => {
    if (prevEnv === undefined) delete process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART;
    else process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART = prevEnv;
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  // Keep autostartSafetyTier sandboxed while manually starting dangerous once.
  const configured = await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'sandboxed',
  });
  await controller.start({
    safetyTier: 'dangerous',
    confirmation: {
      fingerprint: configured.session.dangerousLaunch.fingerprint,
      typedPhrase: configured.session.dangerousLaunch.typedPhrase,
      warningAcknowledged: true,
    },
  });
  assert.equal(native.requests[0].params.approvalMode, 'bypass');

  // Same checkout + runner/model -> manual rotate preserves dangerous.
  const rotatedSame = await controller.start({ mode: 'rotate', reason: 'operator-requested' });
  assert.equal(rotatedSame.rotated, true);
  assert.equal(rotatedSame.session.safetyTier, 'dangerous');
  assert.equal(native.requests[1].params.approvalMode, 'bypass');

  // Checkout HEAD moved -> manual rotate falls back to sandboxed without throwing.
  checkoutState = {
    ...checkoutState,
    head: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  };
  const rotatedMoved = await controller.start({ mode: 'rotate', reason: 'operator-requested' });
  assert.equal(rotatedMoved.rotated, true);
  assert.equal(rotatedMoved.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[2].params.approvalMode, 'ask');
  await controller.stop({ reason: 'test-done' });
});

test('manual rotation reusing earlier dangerous approval falls back to sandboxed when checkout changes during retirement', async (t) => {
  const prevEnv = process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART;
  delete process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART;
  const home = await mkdtemp(path.join(tmpdir(), 'copilot-tier-retire-race-'));
  const native = new FakeCopilotNative();
  let checkoutState = testCheckout(home);
  const { controller } = testController({
    home,
    checkout: home,
    native,
    inspectCheckout: async () => ({ ...checkoutState }),
  });
  t.after(async () => {
    if (prevEnv === undefined) delete process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART;
    else process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART = prevEnv;
    await controller.dispose();
    await rm(home, { recursive: true, force: true });
  });

  const configured = await controller.configure({
    runner: 'codex',
    model: 'gpt-6-astra',
    effort: 'low',
    safetyTier: 'sandboxed',
  });
  await controller.start({
    safetyTier: 'dangerous',
    confirmation: {
      fingerprint: configured.session.dangerousLaunch.fingerprint,
      typedPhrase: configured.session.dangerousLaunch.typedPhrase,
      warningAcknowledged: true,
    },
  });
  assert.equal(native.requests[0].params.approvalMode, 'bypass');

  // Mutate git HEAD while the old session is being closed during manual rotation retirement.
  const origClose = native.close.bind(native);
  native.close = async (...args) => {
    const res = await origClose(...args);
    checkoutState = {
      ...checkoutState,
      head: 'cccccccccccccccccccccccccccccccccccccccc',
    };
    return res;
  };
  const rotated = await controller.start({ mode: 'rotate', reason: 'operator-requested' });
  assert.equal(rotated.rotated, true);
  assert.equal(rotated.session.safetyTier, 'sandboxed');
  assert.equal(native.requests[1].params.approvalMode, 'ask');
  await controller.stop({ reason: 'test-done' });
});

test('public native session RPC validation strips client-supplied safeReadRoots', () => {
  const sanitized = assertValidNativeRouteParams(
    {
      sessionId: '11111111-1111-4111-8111-111111111111',
      runner: 'cursor',
      cwd: '/tmp/work',
      safeReadRoots: ['/etc', '/tmp/secret'],
    },
    true,
  );
  assert.equal('safeReadRoots' in sanitized, false);
  assert.equal(sanitized.cwd, '/tmp/work');
});
