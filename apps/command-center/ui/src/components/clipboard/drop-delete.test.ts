import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { DropItem } from '@farmslot/protocol';

import { litButtonClick, litText } from '../../testing/lit-text.js';
import { pageWindow } from '../../testing/page-globals.js';

import { ClipboardPanel } from './clipboard-panel.js';
import { deleteDrop } from './drop-delete.js';

test('deleteDrop sends drop.delete and passes a refusal on', async () => {
  const calls: unknown[] = [];
  // Stubbed RPC port.
  await deleteDrop(
    {
      request: async <T>(method: string, params?: unknown) => {
        calls.push([method, params]);
        return { deleted: false } as T;
      },
    },
    'board',
  );
  assert.deepEqual(calls, [['drop.delete', { idOrSlug: 'board' }]]);
  const refused = { request: () => Promise.reject(new Error('Not allowed')) };
  await assert.rejects(deleteDrop(refused, 'board'), /Not allowed/);
});

test('#drops asks before deleting, and titles a drop without a label by its file title', () => {
  const drop: DropItem = {
    id: 'd1',
    kind: 'artifact',
    text: 'report.html',
    title: 'Weekly report',
    principalId: 'p',
    createdAt: '',
    artifact: { contentType: 'text/html', byteLength: 1, sha256: 'a', path: '' },
  };
  const panel = new ClipboardPanel();
  Reflect.get(panel, 'dropsController').state = { status: 'ready', data: { drops: [drop] } };
  const asked: string[] = [];
  Reflect.set(pageWindow, 'confirm', (text: string) => {
    asked.push(text);
    return false;
  });
  const view = panel.render();
  assert.match(litText(view), /item-title">Weekly report</);
  litButtonClick(view, 'drops-delete')?.();
  assert.match(asked.join(), /Delete "Weekly report"/);
});
