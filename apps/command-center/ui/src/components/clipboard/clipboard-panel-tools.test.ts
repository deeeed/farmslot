import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { DropItem } from '@farmslot/protocol';

import '../../testing/page-globals.js';

import { litText } from '../../testing/lit-text.js';

import { ClipboardPanel } from './clipboard-panel.js';

test('#drops mounts the change view for a drop with an earlier revision only', () => {
  const artifact = { contentType: 'text/html', byteLength: 1, sha256: 'a', path: '' } as const;
  const base = { kind: 'artifact', text: 'Plan', principalId: 'p', createdAt: '' } as const;
  const plain: DropItem = { ...base, id: 'd1', artifact };
  const revised: DropItem = {
    ...plain,
    previous: { contentType: 'text/html', byteLength: 1, sha256: 'b', pushedAt: '' },
  };
  const panelOf = (drop: DropItem) => {
    const panel = new ClipboardPanel();
    Reflect.get(panel, 'dropsController').state = { status: 'ready', data: { drops: [drop] } };
    Reflect.get(panel, 'tools').sync({ drop });
    return panel;
  };
  assert.doesNotMatch(litText(panelOf(plain).render()), /Changes|<drop-/);
  const panel = panelOf(revised);
  assert.match(litText(panel.render()), /Changes/);
  Reflect.get(panel, 'tools').toggle('changes');
  assert.match(litText(panel.render()), /<drop-changes-view/);
});
