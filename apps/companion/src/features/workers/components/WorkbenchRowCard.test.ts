import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { WorkbenchRecord } from '@farmslot/protocol';

interface PrimitiveProps {
  accessibilityState?: { expanded?: boolean; selected?: boolean };
  children?: ReactNode;
  disabled?: boolean;
  name?: string;
  testID?: string;
}

// Platform stub: react-native primitives render as plain elements so the markup can be read.
mock.module('react-native', {
  namedExports: {
    Pressable: ({ accessibilityState, children, disabled, testID }: PrimitiveProps) =>
      React.createElement(
        'div',
        {
          'data-testid': testID,
          'data-disabled': disabled,
          'data-expanded': accessibilityState?.expanded,
        },
        children,
      ),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: ({ children }: PrimitiveProps) => React.createElement('span', null, children),
    View: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
  },
});
mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: PrimitiveProps) => React.createElement('i', { 'data-icon': name }),
  },
});

const sessionId = '11111111-1111-4111-8111-111111111111';
const chat: WorkbenchRecord = {
  key: `native:local/${sessionId}`,
  ref: { entity: 'native', executionNodeId: 'local', sessionId },
  archetype: 'native-chat',
  title: 'Lead chat',
  roles: {},
  executionCount: 1,
  links: { prs: [], prCount: 0, ticketCount: 0, runCount: 0, dropCount: 28 },
  tmuxLinkCount: 0,
  attention: { descendantCount: 0 },
  leases: [],
  leasesOverflow: false,
  layers: { passive: { failingChecks: 0 } },
  updatedAt: '2026-12-18T10:00:00.000Z',
  revision: 'r1',
};

async function markup(
  record: WorkbenchRecord,
  options: {
    inspects?: boolean;
    compact?: boolean;
    childCount?: number;
    activeChildCount?: number;
    attentionChildCount?: number;
    collapsed?: boolean;
  } = {},
) {
  const { WorkbenchRowCard } = await import('./WorkbenchRowCard');
  const inspects = options.inspects ?? true;
  return renderToStaticMarkup(
    React.createElement(WorkbenchRowCard, {
      record,
      depth: 0,
      watched: false,
      compact: options.compact,
      childCount: options.childCount,
      activeChildCount: options.activeChildCount,
      attentionChildCount: options.attentionChildCount,
      collapsed: options.collapsed,
      onOpen: () => {},
      onInspect: inspects ? () => {} : undefined,
      onToggleWatch: () => {},
      onToggleCollapse: options.childCount ? () => {} : undefined,
    }),
  );
}

test("a chat row opens, pins and shows details; another principal's only shows details", async () => {
  const own = await markup(chat);
  assert.match(own, new RegExp(`data-testid="sessions-native-${sessionId}" data-disabled="false"`));
  assert.match(own, /companion-session-watch-toggle/);
  assert.match(own, /28 drops/);
  const foreign = await markup({ ...chat, title: 'another principal', foreignRedacted: true });
  assert.match(foreign, /data-disabled="true"/);
  assert.match(foreign, /another principal/);
  assert.match(foreign, /sessions-details-/);
  assert.doesNotMatch(foreign, /companion-session-watch-toggle|28 drops/);
  assert.doesNotMatch(await markup(chat, { inspects: false }), /sessions-details-/);
});

test('compact Flat row renders single-line scannable layout without multi-line chip cloud', async () => {
  const compactHtml = await markup(
    {
      ...chat,
      workspace: { slotId: 'macwork-1', repo: 'o/r', branch: 'feat/mobile' },
      attention: { direct: { reason: 'pending-request', since: '' }, descendantCount: 0 },
    },
    { compact: true },
  );
  assert.match(compactHtml, new RegExp(`data-testid="sessions-compact-${chat.key}"`));
  assert.match(compactHtml, new RegExp(`data-testid="sessions-compact-attention-${chat.key}"`));
  assert.match(compactHtml, /Lead chat/);
  assert.match(compactHtml, /needs you/);
  assert.doesNotMatch(compactHtml, /28 drops/);
  assert.doesNotMatch(compactHtml, /macwork-1 · o\/r/);

  const descendantAttentionHtml = await markup(
    {
      ...chat,
      attention: { descendantCount: 2 },
    },
    { compact: true },
  );
  assert.match(
    descendantAttentionHtml,
    new RegExp(`data-testid="sessions-compact-attention-${chat.key}"`),
  );
  assert.match(descendantAttentionHtml, /2 need you/);

  const foreignDescendantHtml = await markup(
    {
      ...chat,
      foreignRedacted: true,
      attention: { descendantCount: 2 },
    },
    { compact: true },
  );
  assert.doesNotMatch(foreignDescendantHtml, /sessions-compact-attention-/);
});

test('Tree parent row with children renders collapsible header bar with chevron, active/total count, and attention badge', async () => {
  const expandedHtml = await markup(chat, {
    childCount: 3,
    activeChildCount: 2,
    attentionChildCount: 1,
    collapsed: false,
  });
  assert.match(
    expandedHtml,
    new RegExp(`data-testid="sessions-tree-toggle-${chat.key}"[^>]*data-expanded="true"`),
  );
  assert.match(expandedHtml, /data-icon="chevron-down"/);
  assert.match(expandedHtml, /2\/3 active · 3 children/);
  assert.match(expandedHtml, new RegExp(`data-testid="sessions-tree-attention-${chat.key}"`));
  assert.match(expandedHtml, /1 need you/);

  const collapsedHtml = await markup(chat, {
    childCount: 3,
    activeChildCount: 2,
    attentionChildCount: 0,
    collapsed: true,
  });
  assert.match(
    collapsedHtml,
    new RegExp(`data-testid="sessions-tree-toggle-${chat.key}"[^>]*data-expanded="false"`),
  );
  assert.match(collapsedHtml, /data-icon="chevron-forward"/);
  assert.match(collapsedHtml, /2\/3 active · 3 children hidden/);
  assert.doesNotMatch(collapsedHtml, /sessions-tree-attention-/);

  const leafHtml = await markup(chat, { childCount: 0 });
  assert.doesNotMatch(leafHtml, /sessions-tree-toggle-/);
});
