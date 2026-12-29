import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildGatewayPairingLink,
  buildGatewayPairingQrPayload,
  COMPANION_APP_SCHEMES,
} from '@farmslot/protocol';

import { readPairingLinkInput } from './pairing-link-input';

const qr = buildGatewayPairingQrPayload(
  {
    url: 'ws://192.168.1.20:7777/ws',
    profileName: "Ada's Mac (home)",
    code: 'fixture-code',
    expiresAt: '2030-01-01T00:00:00.000Z',
  },
  [{ gatewayUrl: 'ws://192.168.1.20:7777/ws', profileName: "Ada's Mac (home)" }],
);
const payload = JSON.stringify(qr);
const link = buildGatewayPairingLink(qr);

test('a pairing link of any build yields the exact QR payload', () => {
  for (const scheme of COMPANION_APP_SCHEMES)
    assert.deepEqual(readPairingLinkInput(buildGatewayPairingLink(qr, scheme)), {
      ok: true,
      payload,
    });
  assert.deepEqual(readPairingLinkInput(link.replace('://pair', ':///pair')), {
    ok: true,
    payload,
  });
  assert.deepEqual(readPairingLinkInput(payload), { ok: true, payload });
});

test('links survive surrounding text, quotes and line wrapping', () => {
  const wrapped = `${link.slice(0, 40)}\n  ${link.slice(40, 90)}\r\n${link.slice(90)}`;
  for (const text of [
    `  ${link}\n`,
    `"${link}"`,
    `<${link}>`,
    `Pair with ${link} today`,
    `Open ${link}.`,
    `(${link}), then tap Pair.`,
    `Here is the link:\n${wrapped}\nIt expires soon.`,
    wrapped,
  ])
    assert.deepEqual(readPairingLinkInput(text), { ok: true, payload }, text);
});

test('anything else explains what to paste instead', () => {
  const message = (text: string) => {
    const result = readPairingLinkInput(text);
    return result.ok ? 'accepted' : result.message;
  };
  assert.match(message('   '), /Paste a pairing link first/);
  assert.match(message('https://farmslot.io'), /not a Farmslot pairing link/);
  assert.match(message('farmslot://settings?section=features'), /not a Farmslot pairing link/);
  for (const damaged of [
    'farmslot://pair?payload=',
    'farmslot://pair?payload=%7B%',
    link.slice(0, -30),
    '{"type":"other"}',
  ])
    assert.match(message(damaged), /incomplete or damaged/, damaged);
});
