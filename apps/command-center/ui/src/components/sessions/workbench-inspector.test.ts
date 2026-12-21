import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { WorkbenchRecord } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

mock.module('./workbench-attention.js', {});
mock.module('./workbench-chat-layers.js', {});
const { renderWorkbenchInspector } = await import('./workbench-inspector.js');

test('linked PRs take their color from the stylesheet, so hover can change it', () => {
  const record: WorkbenchRecord = {
    key: 'native:node-a/s1',
    ref: { entity: 'native', executionNodeId: 'node-a', sessionId: 's1' },
    title: 'Session',
    archetype: 'lead',
    roles: {},
    executionCount: 0,
    links: { prs: [], prCount: 1, ticketCount: 0, runCount: 0, dropCount: 0 },
    tmuxLinkCount: 0,
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: '2026-12-21T00:00:00.000Z',
    revision: '1',
  };
  const rendered = litText(
    renderWorkbenchInspector({
      host: { requestUpdate: () => undefined },
      record,
      detail: {
        leases: [],
        executions: [],
        children: [],
        prs: [
          {
            host: 'example.test',
            repo: 'example/repo',
            number: 7,
            url: 'https://example.test/pull/7',
          },
        ],
      },
      activePane: 'diff-prs',
      loading: false,
      actable: false,
      error: '',
      onSelectPane: () => undefined,
      onSelectRow: () => undefined,
    }),
  );
  const link = rendered.match(/<a\b[^>]*?href=https:\/\/example\.test\/pull\/7[^>]*/)?.[0];
  assert.ok(link, 'PR link rendered');
  assert.match(link, /class="wb-pr-link"/);
  assert.doesNotMatch(link, /\sstyle=/);
});
