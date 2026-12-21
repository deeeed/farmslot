import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type {
  DropArtifactContentType,
  DropItem,
  NativeSessionSendParams,
  NativeSessionSendResult,
} from '@farmslot/protocol';

import { FakeControllerHost } from '../../testing/fake-controller-host.js';

import {
  DropDiagramController,
  type DropDiagramDeps,
  type DropDiagramStore,
} from './drop-diagram-controller.js';

const V1 = '# Plan\n```mermaid\ngraph TD\n  A --> B\n```\n';
const V2 = V1.replace('A --> B', 'A --> Z');
const target = { key: 'n/s', sessionId: 's', executionNodeId: 'n', label: 'Lead' };

const dropAt = (
  sha256: string,
  id = 'drop-1',
  contentType: DropArtifactContentType = 'text/markdown',
): DropItem => ({
  id,
  kind: 'artifact',
  text: 'Plan',
  slug: 'plan',
  principalId: 'p',
  createdAt: '',
  artifact: { contentType, fileName: 'plan.md', byteLength: 1, sha256, path: '' },
});

function setup(store: DropDiagramStore = { drafts: new Map(), attempts: new Map() }) {
  const texts: Record<string, string> = { v1: V1, v2: V2 };
  const sent: NativeSessionSendParams[] = [];
  const gateway = {
    sha: 'v1',
    contentType: 'text/markdown' as DropArtifactContentType,
    state: 'accepted' as NativeSessionSendResult['state'],
  };
  const deps: DropDiagramDeps = {
    read: async (drop) => texts[drop.artifact!.sha256]!,
    draw: async (source) =>
      source.includes('!!')
        ? { error: 'Parse error on line 2' }
        : { imageUrl: `data:${source}`, width: 1, height: 1 },
    current: async () => ({ sha256: gateway.sha, contentType: gateway.contentType }),
    send: async (params) => {
      sent.push(params);
      return { state: gateway.state } as NativeSessionSendResult;
    },
    owner: () => 'arthur',
  };
  const controller = new DropDiagramController(new FakeControllerHost(), deps, store, 0);
  const open = async (sha256: string, id?: string) => {
    controller.open(dropAt(sha256, id));
    await delay(5);
  };
  const edit = async (value: string) => {
    controller.edit(value);
    await delay(5);
  };
  return { controller, open, edit, sent, gateway, texts, store };
}

test('an edit draws live and goes out as a proposal, never as a push', async () => {
  const { controller, open, edit, sent } = setup();
  await open('v1');
  assert.equal(controller.preview?.state, 'ready');
  assert.match(controller.blocked, /Nothing changed/);
  await controller.send(target);
  assert.equal(sent.length, 0);

  await edit('graph TD\n  A --> C');
  assert.equal(controller.preview?.image?.imageUrl, 'data:graph TD\n  A --> C');
  assert.equal(controller.blocked, '');
  await controller.send(undefined);
  assert.match(controller.error, /Choose/);
  await controller.send(target);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /Drop SHA-256: `v1`/);
  assert.match(sent[0]!.text, /\n-\s+A --> B\n\+\s+A --> C\n/);
  assert.match(controller.notice, /Proposed to Lead/);
});

test('a syntax error keeps the draft and the last diagram, and cannot be sent', async () => {
  const { controller, open, edit, sent } = setup();
  await open('v1');
  await edit('graph TD\n  A --> C');
  await edit('graph TD\n  A -->!! C');
  assert.equal(controller.draft?.value, 'graph TD\n  A -->!! C');
  assert.equal(controller.preview?.error, 'Parse error on line 2');
  assert.equal(controller.preview?.image?.imageUrl, 'data:graph TD\n  A --> C');
  assert.match(controller.blocked, /Fix the diagram/);
  await controller.send(target);
  assert.equal(sent.length, 0);

  // Leaving for another drop and coming back finds the broken draft as it was.
  await open('v1', 'drop-2');
  assert.equal(controller.draft?.value, 'graph TD\n  A --> B');
  await open('v1');
  assert.equal(controller.draft?.value, 'graph TD\n  A -->!! C');
  assert.equal(controller.preview?.state, 'error');
  controller.undo();
  await delay(5);
  assert.equal(controller.preview?.state, 'ready');
});

test('a push during the edit makes it stale: kept to copy, refused to send or change', async () => {
  const { controller, open, edit, sent } = setup();
  await open('v1');
  await edit('graph TD\n  A --> C');
  await open('v2');
  assert.equal(controller.stale, true);
  assert.equal(controller.draft?.value, 'graph TD\n  A --> C');
  await controller.send(target);
  await edit('graph TD\n  A --> D');
  assert.equal(sent.length, 0);
  assert.equal(controller.draft?.value, 'graph TD\n  A --> C');

  controller.discard();
  await delay(5);
  assert.deepEqual([controller.stale, controller.draft?.value], [false, 'graph TD\n  A --> Z']);
});

test('the gateway decides at send time, before this view hears of the new revision', async () => {
  const { controller, open, edit, sent, gateway } = setup();
  await open('v1');
  await edit('graph TD\n  A --> C');
  gateway.sha = 'v2';
  await controller.send(target);
  assert.equal(sent.length, 0);
  assert.equal(controller.stale, true);
  assert.match(controller.error, /Not sent: the drop changed/);
  assert.equal(controller.draft?.value, 'graph TD\n  A --> C');
});

test('the same bytes published as another type are another revision', async () => {
  const { controller, open, edit, sent, gateway } = setup();
  await open('v1');
  await edit('graph TD\n  A --> C');
  gateway.contentType = 'text/html';
  await controller.send(target);
  assert.deepEqual([sent.length, controller.stale], [0, true]);
  controller.open(dropAt('v1', 'drop-1', 'text/html'));
  await delay(5);
  assert.deepEqual([controller.blocks.length, controller.stale], [0, true]);
  controller.discard();
  assert.equal(controller.draft, undefined);
});

test('a revision that applied the proposal closes its draft', async () => {
  const { controller, open, edit, texts, store } = setup();
  await open('v1');
  await edit('graph TD\n  A --> Z');
  assert.equal(store.drafts.size, 1);
  assert.ok(texts.v2);
  await open('v2');
  assert.deepEqual([controller.stale, controller.draft?.dirty], [false, false]);
  assert.equal(store.drafts.size, 0);
});

test('an unconfirmed send retries under the same command id; a confirmed one does not', async () => {
  const { controller, open, edit, sent, gateway } = setup();
  await open('v1');
  await edit('graph TD\n  A --> C');
  gateway.state = 'unknown';
  await controller.send(target);
  assert.match(controller.error, /Not confirmed/);
  gateway.state = 'accepted';
  await controller.send(target);
  await controller.send(target);
  const ids = sent.map(({ commandId }) => commandId);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
});
