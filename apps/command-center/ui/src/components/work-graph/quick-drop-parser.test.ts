import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildQuickDropBatchItems,
  parseQuickDropInput,
  QUICK_DROP_FLOW_OPTIONS,
  quickDropKindLabel,
} from './quick-drop-parser.js';

test('parses comma-separated and newline-separated ticket keys with optional titles', () => {
  const result = parseQuickDropInput(
    'PROJ-101, proj-102\nENG-42: Fix login retry loop\n- APP2-7 — Harden cache',
  );
  assert.equal(result.duplicateCount, 0);
  assert.equal(result.items.length, 4);
  assert.deepEqual(
    result.items.map((item) => ({
      kind: item.kind,
      sourceKind: item.sourceKind,
      sourceRef: item.sourceRef,
      title: item.title,
    })),
    [
      { kind: 'ticket', sourceKind: 'jira', sourceRef: 'PROJ-101', title: 'PROJ-101' },
      { kind: 'ticket', sourceKind: 'jira', sourceRef: 'PROJ-102', title: 'PROJ-102' },
      { kind: 'ticket', sourceKind: 'jira', sourceRef: 'ENG-42', title: 'Fix login retry loop' },
      { kind: 'ticket', sourceKind: 'jira', sourceRef: 'APP2-7', title: 'Harden cache' },
    ],
  );
});

test('parses GitHub PR URLs, GitHub Issue URLs, generic URLs, and plain titles', () => {
  const result = parseQuickDropInput(
    [
      'https://github.com/acme/web-app/pull/42/files',
      'https://github.com/acme/web-app/issues/99?tab=comments Fix dark mode contrast',
      'https://docs.example.com/specs/checkout',
      '1. Clean up stale queue retry metrics',
    ].join('\n'),
  );
  assert.equal(result.duplicateCount, 0);
  assert.equal(result.items.length, 4);
  assert.equal(result.items[0]!.kind, 'github-pr');
  assert.equal(result.items[0]!.sourceKind, 'github');
  assert.equal(result.items[0]!.sourceRef, 'acme/web-app#42');
  assert.equal(result.items[0]!.sourceUrl, 'https://github.com/acme/web-app/pull/42');
  assert.equal(result.items[0]!.title, 'PR #42 (acme/web-app)');

  assert.equal(result.items[1]!.kind, 'github-issue');
  assert.equal(result.items[1]!.sourceKind, 'github');
  assert.equal(result.items[1]!.sourceRef, 'acme/web-app#99');
  assert.equal(result.items[1]!.title, 'Fix dark mode contrast');

  assert.equal(result.items[2]!.kind, 'url');
  assert.equal(result.items[2]!.sourceKind, 'manual');
  assert.equal(result.items[2]!.sourceUrl, 'https://docs.example.com/specs/checkout');

  assert.equal(result.items[3]!.kind, 'title');
  assert.equal(result.items[3]!.sourceKind, 'manual');
  assert.equal(result.items[3]!.title, 'Clean up stale queue retry metrics');
  assert.equal(result.items[3]!.sourceRef, undefined);
});

test('deduplicates repeated tickets, URLs, and items already present in the plan', () => {
  const result = parseQuickDropInput(
    [
      'PROJ-101, proj-101',
      'https://github.com/acme/app/pull/12',
      'https://github.com/ACME/app/pull/12/checks',
      'PROJ-200',
      'Fix retry backoff',
      '  fix   retry backoff  ',
    ].join('\n'),
    { existingRefs: new Set(['PROJ-200']) },
  );

  assert.equal(result.duplicateCount, 4);
  assert.deepEqual(
    result.items.map((item) => item.title),
    ['PROJ-101', 'PR #12 (acme/app)', 'Fix retry backoff'],
  );
});

test('handles empty or whitespace-only input cleanly', () => {
  const empty = parseQuickDropInput('   \n , , \n\t ');
  assert.deepEqual(empty, { items: [], duplicateCount: 0 });
  assert.deepEqual(
    QUICK_DROP_FLOW_OPTIONS.map((opt) => opt.value),
    ['dev', 'fix-bug', 'review-pr'],
  );
  assert.equal(quickDropKindLabel('github-pr'), 'GitHub PR');
  assert.equal(quickDropKindLabel('ticket'), 'Ticket');
});

test('buildQuickDropBatchItems maps parsed items into workGraph.addNodesBatch payloads', () => {
  const parsed = parseQuickDropInput(
    'PROJ-101: Add swimlanes\nhttps://github.com/acme/app/pull/7\nPolish empty states',
  );
  const batch = buildQuickDropBatchItems({
    items: parsed.items,
    project: 'acme-web',
    flowType: 'fix-bug',
    pinnedSlotId: 'slot-1',
    startingOrder: 20,
  });

  assert.equal(batch.length, 3);
  assert.deepEqual(batch[0], {
    kind: 'backlog',
    pinnedSlotId: 'slot-1',
    laneOrder: 30,
    createBacklog: {
      project: 'acme-web',
      title: 'Add swimlanes',
      sourceKind: 'jira',
      sourceRef: 'PROJ-101',
      flowType: 'fix-bug',
      status: 'ready',
    },
  });
  assert.equal(batch[1]!.laneOrder, 40);
  assert.equal(batch[1]!.createBacklog?.sourceUrl, 'https://github.com/acme/app/pull/7');
  assert.equal(batch[2]!.laneOrder, 50);
  assert.equal(batch[2]!.createBacklog?.sourceRef, undefined);
});
