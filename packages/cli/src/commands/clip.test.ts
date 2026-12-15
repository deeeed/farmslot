import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { Command } from 'commander';

import { CLIP_ARTIFACT_MAX_BYTES, CLIP_TEXT_MAX_BYTES, Methods } from '@farmslot/protocol';

import {
  clipPushParams,
  dropCliLinks,
  dropCliViewerUrl,
  dropPushParams,
  gatewayHttpBaseFromWsUrl,
  pushDropWithFallback,
  readClipStdin,
  readDropStdin,
  registerClipCommand,
  registerDropCommand,
  resolveClipAttribution,
  resolveDropAttribution,
  tmuxSessionArgs,
} from './clip.js';

test('stdin text becomes the clip, with label and source', async () => {
  const stdin = await readClipStdin(Readable.from([Buffer.from('Slack draft\n'), 'line two\n']));
  assert.deepEqual(clipPushParams({ label: 'Slack · test' }, stdin, 'lane-3'), {
    text: 'Slack draft\nline two\n',
    label: 'Slack · test',
    source: 'lane-3',
  });
});

test('--text and --link need no stdin; a link must be one URL', () => {
  assert.deepEqual(clipPushParams({ text: 'yarn farmslot fleet' }, undefined), {
    text: 'yarn farmslot fleet',
  });
  assert.deepEqual(clipPushParams({ link: 'https://github.com/org/repo/pull/1' }, undefined), {
    text: 'https://github.com/org/repo/pull/1',
    kind: 'link',
  });
  assert.equal(
    clipPushParams({ link: 'https://en.wikipedia.org/wiki/Clipboard_(computing)' }, undefined).text,
    'https://en.wikipedia.org/wiki/Clipboard_(computing)',
  );
  assert.deepEqual(
    clipPushParams({ link: 'farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1' }, undefined),
    {
      text: 'farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1',
      kind: 'link',
    },
  );
  assert.throws(() => clipPushParams({ link: 'github.com/pull/1' }, undefined), /Not an http/);
  assert.throws(() => clipPushParams({ link: 'javascript:alert(1)' }, undefined), /Not an http/);
  assert.throws(
    () => clipPushParams({ link: 'https://example.com', text: 'x' }, undefined),
    /--link takes no other text/,
  );
  assert.throws(() => clipPushParams({}, undefined), /Nothing to drop/);
  assert.throws(() => clipPushParams({}, '  \n'), /Nothing to drop/);
});

test('text over the byte cap fails before anything is sent', async () => {
  const chunks = [Buffer.alloc(CLIP_TEXT_MAX_BYTES, 'a'), Buffer.from('b'), Buffer.alloc(1 << 20)];
  const stdin = await readClipStdin(Readable.from(chunks));
  // Reading stops at the first chunk past the cap instead of buffering the whole pipe.
  assert.equal(stdin.length, CLIP_TEXT_MAX_BYTES + 1);
  assert.throws(() => clipPushParams({}, stdin), /over the 65536-byte limit/);
  assert.equal(
    clipPushParams({}, 'a'.repeat(CLIP_TEXT_MAX_BYTES)).text?.length,
    CLIP_TEXT_MAX_BYTES,
  );
});

test('the lane label comes from TMUX_PANE when a Claude worker starts without TMUX', () => {
  const display = ['display-message', '-p', '-t', '%7', '#S'];
  assert.deepEqual(
    tmuxSessionArgs({ TMUX: '/tmp/tmux-501/default,1,0', TMUX_PANE: '%7' }),
    display,
  );
  assert.deepEqual(tmuxSessionArgs({ TMUX_PANE: '%7' }), display);
  assert.deepEqual(tmuxSessionArgs({ TMUX: '/tmp/tmux-501/default,1,0' }), [
    'display-message',
    '-p',
    '#S',
  ]);
  assert.equal(tmuxSessionArgs({}), undefined);
  assert.equal(tmuxSessionArgs({ TMUX_PANE: 'not-a-pane' }), undefined);
});

test('--file builds artifact push params with MIME detection, slug, tags, and size validation', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-cli-clip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const htmlFile = path.join(dir, 'board.html');
  const htmlBody = '<!doctype html><h1>Farm Board</h1>';
  writeFileSync(htmlFile, htmlBody, 'utf8');

  const params = clipPushParams(
    {
      file: htmlFile,
      label: 'Farm Board',
      slug: 'farm-board',
      tag: ['Ops', 'daily', 'ops'],
      source: 'lead',
      sourceKind: 'copilot',
    },
    undefined,
  );

  assert.deepEqual(params, {
    kind: 'artifact',
    text: 'Farm Board',
    label: 'Farm Board',
    slug: 'farm-board',
    tags: ['ops', 'daily'],
    source: 'lead',
    sourceKind: 'copilot',
    artifact: {
      contentBase64: Buffer.from(htmlBody, 'utf8').toString('base64'),
      contentType: 'text/html',
      fileName: 'board.html',
    },
  });

  // Unsupported extension fails before reading.
  const badExt = path.join(dir, 'script.js');
  writeFileSync(badExt, 'alert(1)', 'utf8');
  assert.throws(() => clipPushParams({ file: badExt }, undefined), /Unsupported artifact file/);

  // Empty file fails cleanly.
  const emptyFile = path.join(dir, 'empty.md');
  writeFileSync(emptyFile, '', 'utf8');
  assert.throws(() => clipPushParams({ file: emptyFile }, undefined), /Artifact file is empty/);

  // Oversized file fails cleanly.
  const hugeFile = path.join(dir, 'huge.svg');
  writeFileSync(hugeFile, Buffer.alloc(CLIP_ARTIFACT_MAX_BYTES + 1, 0x20));
  assert.throws(() => clipPushParams({ file: hugeFile }, undefined), /limit is 5242880/);

  // Cannot combine --file with --link.
  assert.throws(
    () => clipPushParams({ file: htmlFile, link: 'https://example.com' }, undefined),
    /--file cannot be combined with --link/,
  );

  // Invalid slug / tag / source-kind fail before sending.
  assert.throws(
    () => clipPushParams({ file: htmlFile, slug: 'Bad Slug' }, undefined),
    /Invalid slug/,
  );
  assert.throws(
    () => clipPushParams({ file: htmlFile, tag: ['bad tag'] }, undefined),
    /Invalid tag/,
  );
  assert.throws(
    () => clipPushParams({ file: htmlFile, sourceKind: 'invalid' }, undefined),
    /Invalid --source-kind/,
  );
});

test('resolveClipAttribution prioritizes explicit flags, then env session/run, then tmux, then cli', () => {
  assert.deepEqual(
    resolveClipAttribution({ source: 'custom', sourceKind: 'worker' }, {}, () => 'tmux-1'),
    { source: 'custom', sourceKind: 'worker' },
  );
  assert.deepEqual(
    resolveClipAttribution({}, { FARMSLOT_SESSION_LABEL: 'copilot-main' }, () => 'tmux-1'),
    { source: 'copilot-main', sourceKind: 'copilot' },
  );
  assert.deepEqual(
    resolveClipAttribution(
      {},
      { FARMSLOT_SESSION_LABEL: 'lane-2', FARMSLOT_RUN_ID: 'run-42' },
      () => 'tmux-1',
    ),
    { source: 'lane-2', sourceKind: 'worker' },
  );
  assert.deepEqual(
    resolveClipAttribution(
      {},
      { FARMSLOT_RUN_ID: 'run-42', FARMSLOT_SLOT_ID: 'macpro-mm-1' },
      () => 'tmux-1',
    ),
    { source: 'macpro-mm-1', sourceKind: 'worker' },
  );
  assert.deepEqual(
    resolveClipAttribution({}, {}, () => 'sparks'),
    {
      source: 'sparks',
      sourceKind: 'tmux',
    },
  );
  assert.deepEqual(
    resolveClipAttribution({}, {}, () => undefined),
    {
      sourceKind: 'cli',
    },
  );
});

test('gatewayHttpBaseFromWsUrl converts ws/wss gateway targets to clean HTTP(S) bases', () => {
  assert.equal(gatewayHttpBaseFromWsUrl('ws://127.0.0.1:7777'), 'http://127.0.0.1:7777');
  assert.equal(gatewayHttpBaseFromWsUrl('ws://127.0.0.1:7777/ws'), 'http://127.0.0.1:7777');
  assert.equal(
    gatewayHttpBaseFromWsUrl('wss://farm.example.test/ws/'),
    'https://farm.example.test',
  );
});

test('registerDropCommand registers canonical `drop` command with `clip` alias and exports aliases', () => {
  assert.equal(dropPushParams, clipPushParams);
  assert.equal(readDropStdin, readClipStdin);
  assert.equal(resolveDropAttribution, resolveClipAttribution);
  assert.equal(registerDropCommand, registerClipCommand);

  const program = new Command();
  registerDropCommand(program);
  const dropCmd = program.commands.find((cmd) => cmd.name() === 'drop');
  assert.ok(dropCmd, 'expected canonical drop command');
  assert.deepEqual(dropCmd.aliases(), ['clip']);
  const optionFlags = dropCmd.options.map((opt) => opt.long);
  for (const flag of [
    '--text',
    '--link',
    '--file',
    '--label',
    '--slug',
    '--tag',
    '--source',
    '--source-kind',
  ]) {
    assert.ok(optionFlags.includes(flag), `expected option ${flag}`);
  }
});

test('pushDropWithFallback uses drop.push on new gateways and falls back to clip.push on unknown method', async () => {
  const sampleItem = {
    id: 'drop-1',
    kind: 'artifact' as const,
    text: 'Farm Board',
    slug: 'farm-board',
    principalId: 'bot',
    createdAt: '2026-12-05T00:00:00.000Z',
  };

  // New gateway supports drop.push -> prints canonical /drops/<slug>.
  const modernCalls: string[] = [];
  const modern = await pushDropWithFallback(
    {
      call: async <T>(method: string): Promise<T> => {
        modernCalls.push(method);
        return { drop: sampleItem, clip: sampleItem } as T;
      },
    },
    { text: 'hi' },
  );
  assert.deepEqual(modernCalls, [Methods.DROP_PUSH]);
  assert.equal(modern.usedLegacyClipPush, false);
  assert.equal(
    dropCliViewerUrl('wss://farm.example.test/ws', modern.item, modern.usedLegacyClipPush),
    'https://farm.example.test/drops/farm-board',
  );

  // Older gateway rejects drop.push with METHOD_NOT_FOUND -> falls back to clip.push and /clips/<slug>.
  const legacyCalls: string[] = [];
  const legacy = await pushDropWithFallback(
    {
      call: async <T>(method: string): Promise<T> => {
        legacyCalls.push(method);
        if (method === Methods.DROP_PUSH) {
          throw Object.assign(new Error('Unknown method: drop.push'), {
            code: 'METHOD_NOT_FOUND',
          });
        }
        return { clip: sampleItem } as T;
      },
    },
    { text: 'hi' },
  );
  assert.deepEqual(legacyCalls, [Methods.DROP_PUSH, Methods.CLIP_PUSH]);
  assert.equal(legacy.usedLegacyClipPush, true);
  assert.equal(legacy.item.id, 'drop-1');
  assert.equal(
    dropCliViewerUrl('wss://farm.example.test/ws', legacy.item, legacy.usedLegacyClipPush),
    'https://farm.example.test/clips/farm-board',
  );

  // Non-method errors (e.g. auth or validation) are never swallowed into a fallback retry.
  const authCalls: string[] = [];
  await assert.rejects(
    pushDropWithFallback(
      {
        call: async <T>(method: string): Promise<T> => {
          authCalls.push(method);
          throw Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN' });
        },
      },
      { text: 'hi' },
    ),
    /Forbidden/,
  );
  assert.deepEqual(authCalls, [Methods.DROP_PUSH]);
});

test('artifact CLI output retains the HTTP URL alongside the shareable view', () => {
  assert.deepEqual(dropCliLinks('wss://farm.test/ws', { id: 'id-1', slug: 'board' }, false), {
    url: 'https://farm.test/drops/board',
    viewUrl: 'farmslot://view/#drops?drop=board',
  });
  assert.deepEqual(dropCliLinks('ws://farm.test/ws', { id: 'id-1' }, true), {
    url: 'http://farm.test/clips/id-1',
    viewUrl: 'farmslot://view/#drops?drop=id-1',
  });
});
