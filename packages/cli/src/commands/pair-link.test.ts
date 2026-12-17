import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parsePairLinkOptions } from './pair.js';
import { pairOpenCommand, parseCompanionScheme, parsePairOpenTarget } from './pair-link.js';

const link = 'farmslot-development://pair?payload=%7B%7D';

test('each --open target delivers the link with its platform tool', () => {
  const command = (target: string, scheme = 'farmslot-development') => {
    const opened = parsePairOpenTarget(target);
    const { file, args } = pairOpenCommand(opened, link, parseCompanionScheme(scheme));
    return [file, ...args].join(' ');
  };
  assert.equal(command('booted'), `xcrun simctl openurl booted ${link}`);
  assert.equal(
    command('ios-device:00008', 'farmslot-preview'),
    `xcrun devicectl device process launch --device 00008 --payload-url ${link} net.siteed.farmslot.preview`,
  );
  assert.equal(
    command('android:emulator-5554'),
    `adb -s emulator-5554 shell am start -a android.intent.action.VIEW -d ${link}`,
  );
});

test('unknown targets, schemes and lifetimes are refused before a code is minted', () => {
  for (const value of ['', 'iphone', 'ios-sim:', 'usb:123']) {
    assert.throws(() => parsePairOpenTarget(value), { code: 'INVALID_PARAMS' });
  }
  assert.equal(parseCompanionScheme(undefined), 'farmslot');
  assert.throws(() => parseCompanionScheme('farmslot-dev'), { code: 'INVALID_PARAMS' });
  for (const ttl of ['0', '-5', '1.5', 'soon']) {
    assert.throws(() => parsePairLinkOptions({ ttl }), { code: 'INVALID_PARAMS' });
  }
  // --open or --scheme imply --link; plain pair keeps the QR.
  const implied = [{}, { open: 'booted' }, { scheme: 'farmslot-preview' }, { link: true }];
  assert.deepEqual(
    implied.map((o) => parsePairLinkOptions(o).link),
    [false, true, true, true],
  );
});
