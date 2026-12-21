import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { Command } from 'commander';

import { DROP_ARTIFACT_MAX_BYTES, DROP_TEXT_MAX_BYTES, type DropItem } from '@farmslot/protocol';

import { withNativeSessionClaim } from '../native-session-attribution.js';

import {
  dropCliLinks,
  dropCliResult,
  dropPushParams,
  gatewayHttpBaseFromWsUrl,
  readDropStdin,
  registerDropCommand,
  resolveDropAttribution,
  tmuxSessionArgs,
} from './clip.js';

test('stdin text becomes the clip, with label and source', async () => {
  const stdin = await readDropStdin(Readable.from([Buffer.from('Slack draft\n'), 'line two\n']));
  assert.deepEqual(dropPushParams({ label: 'Slack · test' }, stdin, 'lane-3'), {
    text: 'Slack draft\nline two\n',
    label: 'Slack · test',
    source: 'lane-3',
  });
});

test('--text and --link need no stdin; a link must be one URL', () => {
  assert.deepEqual(dropPushParams({ text: 'yarn farmslot fleet' }, undefined), {
    text: 'yarn farmslot fleet',
  });
  assert.deepEqual(dropPushParams({ link: 'https://github.com/org/repo/pull/1' }, undefined), {
    text: 'https://github.com/org/repo/pull/1',
    kind: 'link',
  });
  assert.equal(
    dropPushParams({ link: 'https://en.wikipedia.org/wiki/Clipboard_(computing)' }, undefined).text,
    'https://en.wikipedia.org/wiki/Clipboard_(computing)',
  );
  assert.deepEqual(
    dropPushParams({ link: 'farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1' }, undefined),
    {
      text: 'farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1',
      kind: 'link',
    },
  );
  assert.throws(() => dropPushParams({ link: 'github.com/pull/1' }, undefined), /Not an http/);
  assert.throws(() => dropPushParams({ link: 'javascript:alert(1)' }, undefined), /Not an http/);
  assert.throws(
    () => dropPushParams({ link: 'https://example.com', text: 'x' }, undefined),
    /--link takes no other text/,
  );
  assert.throws(() => dropPushParams({}, undefined), /Nothing to drop/);
  assert.throws(() => dropPushParams({}, '  \n'), /Nothing to drop/);
});

test('text over the byte cap fails before anything is sent', async () => {
  const chunks = [Buffer.alloc(DROP_TEXT_MAX_BYTES, 'a'), Buffer.from('b'), Buffer.alloc(1 << 20)];
  const stdin = await readDropStdin(Readable.from(chunks));
  // Reading stops at the first chunk past the cap instead of buffering the whole pipe.
  assert.equal(stdin.length, DROP_TEXT_MAX_BYTES + 1);
  assert.throws(() => dropPushParams({}, stdin), /over the 65536-byte limit/);
  assert.equal(
    dropPushParams({}, 'a'.repeat(DROP_TEXT_MAX_BYTES)).text?.length,
    DROP_TEXT_MAX_BYTES,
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

  const params = dropPushParams(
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
  assert.throws(() => dropPushParams({ file: badExt }, undefined), /Unsupported artifact file/);

  // Empty file fails cleanly.
  const emptyFile = path.join(dir, 'empty.md');
  writeFileSync(emptyFile, '', 'utf8');
  assert.throws(() => dropPushParams({ file: emptyFile }, undefined), /Artifact file is empty/);

  // Oversized file fails cleanly.
  const hugeFile = path.join(dir, 'huge.svg');
  writeFileSync(hugeFile, Buffer.alloc(DROP_ARTIFACT_MAX_BYTES + 1, 0x20));
  assert.throws(() => dropPushParams({ file: hugeFile }, undefined), /limit is 5242880/);

  // Cannot combine --file with --link.
  assert.throws(
    () => dropPushParams({ file: htmlFile, link: 'https://example.com' }, undefined),
    /--file cannot be combined with --link/,
  );

  // Invalid slug / tag / source-kind fail before sending.
  assert.throws(
    () => dropPushParams({ file: htmlFile, slug: 'Bad Slug' }, undefined),
    /Invalid slug/,
  );
  assert.throws(
    () => dropPushParams({ file: htmlFile, tag: ['bad tag'] }, undefined),
    /Invalid tag/,
  );
  assert.throws(
    () => dropPushParams({ file: htmlFile, sourceKind: 'invalid' }, undefined),
    /Invalid --source-kind/,
  );
});

test('resolveDropAttribution prioritizes explicit flags, then env session/run, then tmux, then cli', () => {
  assert.deepEqual(
    resolveDropAttribution({ source: 'custom', sourceKind: 'worker' }, {}, () => 'tmux-1'),
    { source: 'custom', sourceKind: 'worker' },
  );
  assert.deepEqual(
    resolveDropAttribution({}, { FARMSLOT_SESSION_LABEL: 'copilot-main' }, () => 'tmux-1'),
    { source: 'copilot-main', sourceKind: 'copilot' },
  );
  assert.deepEqual(
    resolveDropAttribution(
      {},
      { FARMSLOT_SESSION_LABEL: 'lane-2', FARMSLOT_RUN_ID: 'run-42' },
      () => 'tmux-1',
    ),
    { source: 'lane-2', sourceKind: 'worker' },
  );
  assert.deepEqual(
    resolveDropAttribution(
      {},
      { FARMSLOT_RUN_ID: 'run-42', FARMSLOT_SLOT_ID: 'macpro-mm-1' },
      () => 'tmux-1',
    ),
    { source: 'macpro-mm-1', sourceKind: 'worker' },
  );
  assert.deepEqual(
    resolveDropAttribution({}, {}, () => 'sparks'),
    {
      source: 'sparks',
      sourceKind: 'tmux',
    },
  );
  assert.deepEqual(
    resolveDropAttribution({}, {}, () => undefined),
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

test('registerDropCommand registers `drop` with no `clip` alias', () => {
  const program = new Command();
  registerDropCommand(program);
  const dropCmd = program.commands.find((cmd) => cmd.name() === 'drop');
  assert.ok(dropCmd, 'expected drop command');
  assert.deepEqual(dropCmd.aliases(), []);
  assert.equal(
    program.commands.some((cmd) => cmd.name() === 'clip' || cmd.aliases().includes('clip')),
    false,
  );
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

test('artifact CLI output retains the HTTP URL alongside the shareable view', () => {
  assert.deepEqual(dropCliLinks('wss://farm.test/ws', { id: 'id-1', slug: 'board' }), {
    url: 'https://farm.test/drops/board',
    viewUrl: 'farmslot://view/#drops?drop=board',
  });
  assert.deepEqual(dropCliLinks('ws://farm.test/ws', { id: 'id-1' }), {
    url: 'http://farm.test/drops/id-1',
    viewUrl: 'farmslot://view/#drops?drop=id-1',
  });
});

test('--json prints only the drop and its links, even from a gateway that still returns clip', () => {
  const text: DropItem = {
    id: 'id-1',
    kind: 'text',
    text: 'hello',
    principalId: 'farm',
    createdAt: '2026-12-17T00:00:00Z',
  };
  const board: DropItem = { ...text, id: 'id-2', kind: 'artifact', slug: 'board' };
  const olderGateway = { clip: board, drop: board };
  assert.deepEqual(dropCliResult('ws://farm.test/ws', olderGateway), {
    drop: board,
    url: 'http://farm.test/drops/board',
    viewUrl: 'farmslot://view/#drops?drop=board',
  });
  const olderText = { clip: text, drop: text };
  assert.deepEqual(dropCliResult('ws://farm.test/ws', olderText), { drop: text });
  const nativeSession = { sessionId: 'session-1', executionNodeId: 'local', verified: true };
  assert.deepEqual(dropCliResult('ws://farm.test/ws', { drop: text, nativeSession }), {
    drop: text,
    nativeSession,
  });
});

test('drop --link with a GitHub PR URL attaches nativeSession claim from env for gateway auto-link', () => {
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const params = withNativeSessionClaim(
    dropPushParams({ link: 'https://github.com/deeeed/farmslot/pull/3178' }, undefined),
    {
      FARMSLOT_NATIVE_SESSION_ID: sessionId,
      FARMSLOT_NATIVE_EXECUTION_NODE_ID: 'macwork',
    },
  );
  assert.deepEqual(params, {
    kind: 'link',
    text: 'https://github.com/deeeed/farmslot/pull/3178',
    nativeSession: { sessionId, executionNodeId: 'macwork' },
  });
});
