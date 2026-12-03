import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createQuitController } from '../src/quit-controller.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('interactive quit prompts once, deduplicates concurrent requests, cancels cleanly, and exits on confirm', async () => {
  let dialogGate = deferred();
  let confirmCalls = 0;
  const cleanupCalls = [];
  const exitCodes = [];
  const errors = [];

  const controller = createQuitController({
    isReady: () => true,
    confirmQuit: () => {
      confirmCalls += 1;
      return dialogGate.promise;
    },
    cleanup: async (opts) => {
      cleanupCalls.push(opts);
    },
    exit: (code) => {
      exitCodes.push(code);
    },
    reportError: (title, error, opts) => {
      errors.push({ title, error, opts });
    },
  });

  // First interactive quit opens one dialog; repeated Cmd+Q shares the same in-flight promise.
  const first = controller.requestConfirmedQuit();
  const duplicate = controller.requestConfirmedQuit();
  assert.strictEqual(first, duplicate);
  assert.equal(confirmCalls, 1);
  assert.equal(controller.isQuitting(), false);

  // Cancelling keeps the app alive and allows subsequent quit prompts.
  dialogGate.resolve(false);
  assert.equal(await first, false);
  assert.equal(controller.isQuitting(), false);
  assert.equal(cleanupCalls.length, 0);
  assert.equal(exitCodes.length, 0);

  // Second interactive quit confirms -> runs cleanup once and exits with code 0.
  dialogGate = deferred();
  const second = controller.requestConfirmedQuit();
  assert.equal(confirmCalls, 2);
  dialogGate.resolve(true);
  assert.equal(await second, true);
  assert.equal(controller.isQuitting(), true);
  assert.deepEqual(cleanupCalls, [{ interactive: true }]);
  assert.deepEqual(exitCodes, [0]);
  assert.equal(errors.length, 0);
});

test('interactive quit confirmation failure reports interactive error and keeps app alive', async () => {
  const errors = [];
  const exitCodes = [];
  const cleanupCalls = [];

  const controller = createQuitController({
    isReady: () => true,
    confirmQuit: async () => {
      throw new Error('dialog failed');
    },
    cleanup: async (opts) => {
      cleanupCalls.push(opts);
    },
    exit: (code) => {
      exitCodes.push(code);
    },
    reportError: (title, error, opts) => {
      errors.push({ title, message: error.message, opts });
    },
  });

  assert.equal(await controller.requestConfirmedQuit(), false);
  assert.equal(controller.isQuitting(), false);
  assert.equal(cleanupCalls.length, 0);
  assert.equal(exitCodes.length, 0);
  assert.deepEqual(errors, [
    { title: 'Could not confirm quit', message: 'dialog failed', opts: { interactive: true } },
  ]);
});

test('programmatic before-quit bypasses confirmation dialog, prevents default, cleans up once, and exits cleanly', async () => {
  let confirmCalls = 0;
  const cleanupGate = deferred();
  const cleanupCalls = [];
  const exitCodes = [];
  let prevented = 0;

  const controller = createQuitController({
    isReady: () => true,
    confirmQuit: async () => {
      confirmCalls += 1;
      return false;
    },
    cleanup: async (opts) => {
      cleanupCalls.push(opts);
      await cleanupGate.promise;
    },
    exit: (code) => {
      exitCodes.push(code);
    },
  });

  const event1 = {
    preventDefault() {
      prevented += 1;
    },
  };
  const event2 = {
    preventDefault() {
      prevented += 1;
    },
  };

  const p1 = controller.handleBeforeQuit(event1);
  assert.equal(controller.isQuitting(), true);
  assert.equal(prevented, 1);
  assert.equal(confirmCalls, 0);

  // Repeated before-quit while cleanup is in flight stays idempotent and still prevents default.
  const p2 = controller.handleBeforeQuit(event2);
  assert.strictEqual(p1, p2);
  assert.equal(prevented, 2);

  cleanupGate.resolve();
  await p1;

  assert.equal(confirmCalls, 0);
  assert.deepEqual(cleanupCalls, [{ interactive: false }]);
  assert.deepEqual(exitCodes, [0]);
});

test('before-quit before app readiness does not block native exit (single-instance / startup failure)', () => {
  let prevented = 0;
  let cleanupCalls = 0;
  let exitCalls = 0;

  const controller = createQuitController({
    isReady: () => false,
    confirmQuit: async () => true,
    cleanup: () => {
      cleanupCalls += 1;
    },
    exit: () => {
      exitCalls += 1;
    },
  });

  const result = controller.handleBeforeQuit({
    preventDefault() {
      prevented += 1;
    },
  });

  assert.equal(result, null);
  assert.equal(prevented, 0);
  assert.equal(cleanupCalls, 0);
  assert.equal(exitCalls, 0);
  assert.equal(controller.isQuitting(), false);
});

test('SIGTERM and SIGINT set quitting synchronously, bypass confirmation modal, and are idempotent', async () => {
  let confirmCalls = 0;
  const cleanupGate = deferred();
  const cleanupCalls = [];
  const exitCodes = [];

  const controller = createQuitController({
    isReady: () => true,
    confirmQuit: async () => {
      confirmCalls += 1;
      return false;
    },
    cleanup: async (opts) => {
      cleanupCalls.push(opts);
      await cleanupGate.promise;
    },
    exit: (code) => {
      exitCodes.push(code);
    },
  });

  const pTerm = controller.handleSignal('SIGTERM');
  assert.equal(controller.isQuitting(), true);
  const pInt = controller.handleSignal('SIGINT');
  assert.strictEqual(pTerm, pInt);

  // Interactive quit arriving after signal shares the active shutdown without opening a dialog.
  const pInteractive = controller.requestConfirmedQuit();
  assert.equal(confirmCalls, 0);

  cleanupGate.resolve();
  await Promise.all([pTerm, pInteractive]);

  assert.equal(confirmCalls, 0);
  assert.deepEqual(cleanupCalls, [{ interactive: false }]);
  assert.deepEqual(exitCodes, [0]);
});

test('signal or programmatic before-quit overrides an open interactive quit dialog without blocking or double cleanup', async () => {
  const dialogGate = deferred();
  const cleanupCalls = [];
  const exitCodes = [];
  const errors = [];

  const controller = createQuitController({
    isReady: () => true,
    confirmQuit: () => dialogGate.promise,
    cleanup: async (opts) => {
      cleanupCalls.push(opts);
    },
    exit: (code) => {
      exitCodes.push(code);
    },
    reportError: (title, error, opts) => {
      errors.push({ title, error, opts });
    },
  });

  const interactivePromise = controller.requestConfirmedQuit();
  assert.equal(controller.isQuitting(), false);

  // While the native Quit sheet is still open, a deploy SIGTERM arrives.
  const signalPromise = controller.handleSignal('SIGTERM');
  assert.equal(controller.isQuitting(), true);
  await signalPromise;

  assert.deepEqual(cleanupCalls, [{ interactive: false }]);
  assert.deepEqual(exitCodes, [0]);

  // Even if the dismissed dialog rejects or resolves afterwards, no error or duplicate exit occurs.
  dialogGate.reject(new Error('sheet dismissed by teardown'));
  assert.equal(await interactivePromise, false);
  assert.equal(errors.length, 0);
  assert.equal(cleanupCalls.length, 1);
  assert.deepEqual(exitCodes, [0]);
});

test('cleanup failure reports error with interactive flag and exits with status 1', async () => {
  const errors = [];
  const exitCodes = [];

  const controller = createQuitController({
    isReady: () => true,
    confirmQuit: async () => true,
    cleanup: async () => {
      throw new Error('server close failed');
    },
    exit: (code) => {
      exitCodes.push(code);
    },
    reportError: (title, error, opts) => {
      errors.push({ title, message: error.message, opts });
    },
  });

  await controller.handleSignal('SIGTERM');
  assert.deepEqual(errors, [
    {
      title: 'Could not stop Farmslot',
      message: 'server close failed',
      opts: { interactive: false },
    },
  ]);
  assert.deepEqual(exitCodes, [1]);
});

test('before-quit during active shutdown before readiness still prevents default', async () => {
  const cleanupGate = deferred();
  let prevented = 0;

  const controller = createQuitController({
    isReady: () => false,
    confirmQuit: async () => true,
    cleanup: () => cleanupGate.promise,
    exit: () => {},
  });

  const pSignal = controller.handleSignal('SIGTERM');
  const pBeforeQuit = controller.handleBeforeQuit({
    preventDefault() {
      prevented += 1;
    },
  });
  assert.strictEqual(pBeforeQuit, pSignal);
  assert.equal(prevented, 1);

  cleanupGate.resolve();
  await pSignal;
});
