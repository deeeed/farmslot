import assert from 'node:assert/strict';
import test from 'node:test';

import { decideShellWorker, type ShellWorkerEnvironment } from './register-shell-worker.js';

const browser: ShellWorkerEnvironment = {
  production: true,
  supported: true,
  secure: true,
  desktop: false,
  protocol: 'https:',
  userAgent: 'Mozilla/5.0 Chrome/143.0.0.0 Safari/537.36',
  webdriver: false,
  setting: null,
};

test('only a built app in an ordinary browser registers the shell worker', () => {
  assert.equal(decideShellWorker(browser), 'register');
  for (const refused of [
    { production: false },
    { supported: false },
    { secure: false },
    { desktop: true },
    { protocol: 'file:' },
    { userAgent: `${browser.userAgent} Electron/39.0.0` },
    { userAgent: 'Mozilla/5.0 HeadlessChrome/143.0.0.0' },
    { webdriver: true },
  ])
    assert.equal(decideShellWorker({ ...browser, ...refused }), 'skip', JSON.stringify(refused));
});

test('the setting enables automated browsers and removes an installed worker', () => {
  assert.equal(decideShellWorker({ ...browser, webdriver: true, setting: 'on' }), 'register');
  assert.equal(decideShellWorker({ ...browser, desktop: true, setting: 'on' }), 'skip');
  assert.equal(decideShellWorker({ ...browser, setting: 'off' }), 'remove');
});
