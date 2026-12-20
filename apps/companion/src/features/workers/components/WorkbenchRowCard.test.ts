import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { WorkbenchRecord } from '@farmslot/protocol';

interface PrimitiveProps {
  children?: ReactNode;
  disabled?: boolean;
  testID?: string;
}

// Platform stub: react-native primitives render as plain elements so the markup can be read.
mock.module('react-native', {
  namedExports: {
    Pressable: ({ children, disabled, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID, 'data-disabled': disabled }, children),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: ({ children }: PrimitiveProps) => React.createElement('span', null, children),
    View: ({ children }: PrimitiveProps) => React.createElement('div', null, children),
  },
});
mock.module('@expo/vector-icons', {
  namedExports: { Ionicons: () => React.createElement('i') },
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

async function markup(record: WorkbenchRecord, inspects = true) {
  const { WorkbenchRowCard } = await import('./WorkbenchRowCard');
  return renderToStaticMarkup(
    React.createElement(WorkbenchRowCard, {
      record,
      depth: 0,
      watched: false,
      onOpen: () => {},
      onInspect: inspects ? () => {} : undefined,
      onToggleWatch: () => {},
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
  assert.doesNotMatch(await markup(chat, false), /sessions-details-/);
});
