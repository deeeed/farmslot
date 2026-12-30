import assert from 'node:assert/strict';
import { test } from 'node:test';

import { diagnoseMicrophone, type MicrophoneSurroundings } from './microphone-problem.js';

const browser: MicrophoneSurroundings = {
  secure: true,
  origin: 'https://farm.test',
  desktop: false,
  mac: true,
  sitePermission: 'denied',
};
const app = { ...browser, desktop: true, sitePermission: undefined };
const error = (name: string, message = '') => new DOMException(message, name);
const refused = error('NotAllowedError', 'Permission denied');

test('each cause gets its own way out', () => {
  const cases: [unknown, MicrophoneSurroundings, string, RegExp][] = [
    [null, { ...browser, secure: false, origin: 'http://10.0.0.2' }, 'insecure', /over HTTPS/],
    [null, browser, 'unsupported', /cannot record/],
    [refused, browser, 'site-blocked', /https:\/\/farm\.test.*site settings/],
    [refused, { ...browser, sitePermission: 'prompt' }, 'dismissed', /choose Allow/],
    [refused, { ...browser, sitePermission: 'granted' }, 'system-blocked', /System Settings/],
    [
      error('NotAllowedError', 'Permission denied by system'),
      { ...browser, mac: false },
      'system-blocked',
      /system privacy settings/,
    ],
    [refused, { ...app, systemAccess: 'denied' }, 'system-blocked', /Farmslot.*System Settings/],
    [refused, { ...app, systemAccess: 'granted' }, 'unknown', /Restart the app/],
    [refused, app, 'desktop-outdated', /Update the app/],
    [error('NotFoundError'), browser, 'missing', /Connect one/],
    [error('NotReadableError'), browser, 'busy', /Another app/],
    [new Error('odd'), browser, 'unknown', /odd/],
  ];
  for (const [cause, around, kind, message] of cases) {
    const problem = diagnoseMicrophone(cause, around);
    assert.equal(problem.kind, kind);
    assert.match(problem.message, message);
    assert.equal(problem.opensSettings === true, around.systemAccess === 'denied', kind);
  }
});
