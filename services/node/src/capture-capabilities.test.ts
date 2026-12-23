import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CaptureBusyRecovery,
  type CaptureDoctorOutcome,
  discoverCapture,
  parseDoctorResult,
  shareDiscovery,
  STARTUP_BUSY_RETRY_DELAYS_MS,
  watchCaptureBusyRecovery,
} from './capture-capabilities.js';

const BUSY_MESSAGE =
  'another capture-helper command is using ScreenCaptureKit on this host; wait for it to finish';

function doctorReport(checks: Array<{ code: string; ok: boolean; message?: string }>): string {
  const required = checks.map((check) => ({ id: check.code, required: true, ...check }));
  const failures = required.filter((check) => !check.ok).map((check) => check.code);
  return JSON.stringify(
    { ok: failures.length === 0, checks: required, summary: { requiredFailureCodes: failures } },
    null,
    2,
  );
}

const busyStdout = doctorReport([
  { code: 'helper_version', ok: true },
  { code: 'capture_busy', ok: false, message: BUSY_MESSAGE },
]);
const busy: CaptureDoctorOutcome = { status: 'busy', reason: BUSY_MESSAGE };
const supported: CaptureDoctorOutcome = { status: 'supported' };

function scripted(outcomes: CaptureDoctorOutcome[]) {
  const calls = { count: 0 };
  const probe = () => {
    const outcome = outcomes[Math.min(calls.count, outcomes.length - 1)]!;
    calls.count += 1;
    return Promise.resolve(outcome);
  };
  return { probe, calls };
}

const tick = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test('overlapping discoveries share one run, and a later one starts afresh', async () => {
  const runs: Array<() => void> = [];
  const discover = shareDiscovery(
    () => new Promise<number>((resolve) => runs.push(() => resolve(runs.length))),
  );

  const first = discover();
  assert.equal(discover(), first);
  assert.equal(runs.length, 1);
  runs[0]!();
  assert.equal(await first, 1);

  const next = discover();
  assert.notEqual(next, first);
  assert.equal(runs.length, 2);
  runs[1]!();
  assert.equal(await next, 2);
});

test('a non-zero doctor exit is parsed as its structured report, not a raw JSON dump', () => {
  const outcome = parseDoctorResult({ stdout: busyStdout, stderr: '', exitCode: 1 });
  assert.deepEqual(outcome, busy);

  const denied = parseDoctorResult({
    stdout: doctorReport([
      { code: 'capture_busy', ok: false, message: BUSY_MESSAGE },
      {
        code: 'screen_recording_permission',
        ok: false,
        message: 'Screen Recording is not granted',
      },
    ]),
    stderr: '',
    exitCode: 1,
  });
  assert.deepEqual(denied, {
    status: 'unsupported',
    reason: `${BUSY_MESSAGE}; Screen Recording is not granted`,
  });
  assert.doesNotMatch(JSON.stringify(denied), /\{\\n|"checks"/);
});

test('a missing Accessibility grant limits streams only, and only when the doctor says so', async () => {
  const check = (code: string, ok: boolean) => ({ code, ok, required: false });
  const parse = (...checks: ReturnType<typeof check>[]) =>
    parseDoctorResult({ stdout: JSON.stringify({ ok: true, checks }), stderr: '', exitCode: 0 });
  assert.deepEqual(parse(check('ffmpeg_missing', false), check('accessibility_trusted', true)), {
    status: 'supported',
  });
  const denied = parse(check('accessibility_not_trusted', false));
  const { capabilities, busy } = await discoverCapture(async () => denied, []);
  assert.equal(busy, false);
  assert.deepEqual(
    capabilities.map(({ capability, status }) => [capability, status]),
    [
      ['capture.screenshot', 'supported'],
      ['capture.stream', 'partial'],
      ['record.video', 'supported'],
    ],
  );
  assert.match(
    capabilities[1]!.reason ?? '',
    /^accessibility_not_trusted: .*Accessibility, enable/,
  );
});

test('an unparseable failure reports one readable line', () => {
  const outcome = parseDoctorResult({
    stdout: '',
    stderr: '\n  dyld: Library not loaded\n  more detail\n',
    exitCode: 134,
  });
  assert.deepEqual(outcome, {
    status: 'unsupported',
    reason: 'capture-helper doctor failed: dyld: Library not loaded',
  });
  assert.deepEqual(parseDoctorResult({ stdout: '', stderr: '', exitCode: 2 }), {
    status: 'unsupported',
    reason: 'capture-helper doctor failed: exit 2',
  });
  assert.deepEqual(
    parseDoctorResult({
      stdout: doctorReport([{ code: 'ok', ok: true }]),
      stderr: '',
      exitCode: 0,
    }),
    supported,
  );
});

test('a transient capture_busy is retried and registers supported capture', async () => {
  const { probe, calls } = scripted([busy, busy, supported]);
  const waits: number[] = [];
  const discovery = await discoverCapture(probe, STARTUP_BUSY_RETRY_DELAYS_MS, async (ms) => {
    waits.push(ms);
  });
  assert.equal(calls.count, 3);
  assert.deepEqual(waits, [1_000, 1_500]);
  assert.equal(discovery.busy, false);
  assert.deepEqual(
    discovery.capabilities.map((capability) => capability.status),
    ['supported', 'supported', 'supported'],
  );
});

test('startup retries stay bounded and report busy with a readable reason', async () => {
  const { probe, calls } = scripted([busy]);
  const waits: number[] = [];
  const discovery = await discoverCapture(probe, STARTUP_BUSY_RETRY_DELAYS_MS, async (ms) => {
    waits.push(ms);
  });
  assert.equal(calls.count, 4);
  assert.ok(waits.reduce((total, ms) => total + ms, 0) <= 5_000);
  assert.equal(discovery.busy, true);
  for (const capability of discovery.capabilities) {
    assert.equal(capability.status, 'unsupported');
    assert.equal(capability.reason, BUSY_MESSAGE);
  }
});

test('a non-busy doctor failure fails fast without retrying', async () => {
  const { probe, calls } = scripted([{ status: 'unsupported', reason: 'permission denied' }]);
  const waits: number[] = [];
  const discovery = await discoverCapture(probe, STARTUP_BUSY_RETRY_DELAYS_MS, async (ms) => {
    waits.push(ms);
  });
  assert.equal(calls.count, 1);
  assert.deepEqual(waits, []);
  assert.equal(discovery.busy, false);
});

test('a persistent capture_busy clears on background re-probe and asks to re-declare', async () => {
  const { probe, calls } = scripted([busy, busy, supported]);
  let redeclared = 0;
  watchCaptureBusyRecovery(() => ++redeclared > 0, probe, [1, 1, 1, 1]);
  await tick(30);
  assert.equal(calls.count, 3);
  assert.equal(redeclared, 1);
});

test('a failed or inconclusive re-probe is not taken as recovery', async () => {
  const timedOut: CaptureDoctorOutcome = {
    status: 'unsupported',
    reason: 'capture-helper doctor failed: exit 124',
  };
  const { probe, calls } = scripted([timedOut, busy, supported]);
  let redeclared = 0;
  watchCaptureBusyRecovery(() => ++redeclared > 0, probe, [1, 1, 1]);
  await tick(30);
  assert.equal(calls.count, 3);
  assert.equal(redeclared, 1);
});

test('re-declaration defers while the node is busy and retries on the next probe', async () => {
  const { probe, calls } = scripted([supported]);
  const answers = [false, false, true];
  let asked = 0;
  watchCaptureBusyRecovery(() => answers[asked++]!, probe, [1, 1, 1, 1, 1]);
  await tick(40);
  assert.equal(asked, 3);
  assert.equal(calls.count, 3);
});

test('background re-probe gives up after its last delay', async () => {
  const { probe, calls } = scripted([busy]);
  let redeclared = 0;
  const warn = console.warn;
  console.warn = () => {};
  try {
    watchCaptureBusyRecovery(() => ++redeclared > 0, probe, [1, 1]);
    await tick(30);
  } finally {
    console.warn = warn;
  }
  assert.equal(calls.count, 2);
  assert.equal(redeclared, 0);
});

test('stopping the re-probe on disconnect cancels its timer and any in-flight result', async () => {
  const { probe, calls } = scripted([supported]);
  let redeclared = 0;
  const stop = watchCaptureBusyRecovery(() => ++redeclared > 0, probe, [5]);
  stop();
  await tick(20);
  assert.equal(calls.count, 0);
  assert.equal(redeclared, 0);

  let release: (outcome: CaptureDoctorOutcome) => void = () => {};
  const pending = () => new Promise<CaptureDoctorOutcome>((resolve) => (release = resolve));
  const stopInFlight = watchCaptureBusyRecovery(() => ++redeclared > 0, pending, [1]);
  await tick(10);
  stopInFlight();
  release(supported);
  await tick();
  assert.equal(redeclared, 0);
});

test('the recovery owner watches only busy registrations, keeps one watch, and disposes', async () => {
  const { probe, calls } = scripted([supported]);
  const recovery = new CaptureBusyRecovery(probe, [5]);
  const busyDiscovery = { capabilities: [], busy: true };
  let redeclared = 0;
  const count = (by: number) => () => (redeclared += by) > 0;
  recovery.track({ capabilities: [], busy: false }, count(1000));
  recovery.track(busyDiscovery, count(1));
  recovery.track(busyDiscovery, count(10));
  await tick(20);
  assert.equal(calls.count, 1);
  assert.equal(redeclared, 10);

  recovery.track(busyDiscovery, count(100));
  recovery.disarm();
  await tick(20);
  assert.equal(calls.count, 1);

  recovery.dispose();
  recovery.track(busyDiscovery, count(100));
  await tick(20);
  assert.equal(calls.count, 1);
  assert.equal(redeclared, 10);
});
