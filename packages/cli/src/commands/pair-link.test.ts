import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  pairOpenCommand,
  parseCompanionScheme,
  parsePairLinkOptions,
  parsePairOpenTarget,
  schemeApprovalCommand,
} from './pair-link.js';

const link = 'farmslot-development://pair?payload=%7B%7D';

test('each --open target delivers the link with its platform tool', () => {
  const command = (target: string, scheme = 'farmslot-development') => {
    const opened = parsePairOpenTarget(target);
    const { file, args } = pairOpenCommand(opened, link, parseCompanionScheme(scheme));
    return [file, ...args].join(' ');
  };
  assert.equal(command(' booted '), `xcrun simctl openurl booted ${link}`);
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

test('--scheme takes a variant name and a bad one lists the valid schemes', () => {
  assert.equal(parseCompanionScheme('development'), 'farmslot-development');
  assert.equal(parseCompanionScheme('preview'), 'farmslot-preview');
  assert.equal(parseCompanionScheme('farmslot-preview'), 'farmslot-preview');
  assert.equal(parseCompanionScheme(undefined), 'farmslot');
  assert.throws(() => parseCompanionScheme('dev'), {
    code: 'INVALID_PARAMS',
    message:
      "Unknown Companion scheme 'dev'. Valid schemes: farmslot, farmslot-preview, farmslot-development.",
  });
});

test('a simulator target pre-approves the scheme for its app before the link opens', () => {
  const approval = (target: string, scheme: string) => {
    const command = schemeApprovalCommand(
      parsePairOpenTarget(target),
      parseCompanionScheme(scheme),
    );
    return command && [command.file, ...command.args].join(' ');
  };
  assert.equal(
    approval('ios-sim:SIM-1', 'development'),
    'xcrun simctl spawn SIM-1 defaults write com.apple.launchservices.schemeapproval com.apple.CoreSimulator.CoreSimulatorBridge-->farmslot-development -string net.siteed.farmslot.development',
  );
  assert.equal(
    approval('booted', 'farmslot'),
    'xcrun simctl spawn booted defaults write com.apple.launchservices.schemeapproval com.apple.CoreSimulator.CoreSimulatorBridge-->farmslot -string net.siteed.farmslot',
  );
  // Devices and emulators have no simulator approval store.
  assert.equal(approval('ios-device:00008', 'farmslot'), null);
  assert.equal(approval('android:emulator-5554', 'farmslot'), null);
});
