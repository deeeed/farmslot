import assert from 'node:assert/strict';
import test from 'node:test';

import { deviceRefusal, refusalEndsControl } from './device-refusals.js';

test('refusals are read from the code or the message, and say what to do', () => {
  const byCode = Object.assign(new Error('TAKEOVER_QUIESCE_FAILED: worker alive'), {
    code: 'TAKEOVER_QUIESCE_FAILED',
  });
  assert.deepEqual(deviceRefusal(byCode), {
    code: 'TAKEOVER_QUIESCE_FAILED',
    message:
      'The run did not stop in time, so you were not given control. The run still owns the device. (worker alive)',
  });
  const untrusted = (details?: object) =>
    deviceRefusal(
      Object.assign(new Error('GEOMETRY_UNTRUSTED: not cropped'), {
        code: 'GEOMETRY_UNTRUSTED',
        details,
      }),
    ).message;
  assert.match(
    untrusted({ untrustedReason: 'accessibility_not_trusted' }),
    /System Settings → Privacy & Security → Accessibility.*\(accessibility_not_trusted: not cropped\)$/,
  );
  assert.match(
    untrusted({ untrustedReason: 'orientation_mismatch' }),
    /wrong place\. \(orientation_mismatch: not cropped\)$/,
  );
  // An older node gives no reason.
  assert.match(untrusted(), /wrong place\. \(not cropped\)$/);
  assert.equal(deviceRefusal(new Error('CONTROL_NOT_HELD: no session')).code, 'CONTROL_NOT_HELD');
  assert.deepEqual(deviceRefusal(new Error('socket: closed')), {
    code: null,
    message: 'socket: closed',
  });
  assert.equal(refusalEndsControl('CONTROL_NOT_HELD'), true);
  assert.equal(refusalEndsControl('STALE_CONTROL_EPOCH'), false);
});
