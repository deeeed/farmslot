import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

interface PrimitiveProps {
  accessibilityLabel?: string;
  accessibilityState?: { expanded?: boolean; selected?: boolean };
  children?: ReactNode;
  name?: string;
  placeholder?: string;
  testID?: string;
  value?: string;
}

mock.module('react-native', {
  namedExports: {
    Pressable: ({ accessibilityLabel, accessibilityState, children, testID }: PrimitiveProps) =>
      React.createElement(
        'button',
        {
          'data-testid': testID,
          'data-expanded': accessibilityState?.expanded,
          'data-selected': accessibilityState?.selected,
          'aria-label': accessibilityLabel,
        },
        children,
      ),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: ({ children }: PrimitiveProps) => React.createElement('span', null, children),
    TextInput: ({ placeholder, testID, value }: PrimitiveProps) =>
      React.createElement('input', { 'data-testid': testID, placeholder, defaultValue: value }),
    View: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
  },
});

mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: PrimitiveProps) => React.createElement('i', { 'data-icon': name }),
  },
});

mock.module('../../../components/ui/SegmentedControl', {
  namedExports: {
    SegmentedControl: ({
      options,
      value,
    }: {
      options: readonly { value: string; label: string; testID?: string }[];
      value: string;
    }) =>
      React.createElement(
        'div',
        { 'data-segmented': 'true', 'data-value': value },
        options.map((option) =>
          React.createElement(
            'button',
            {
              key: option.value,
              'data-testid': option.testID,
              'data-selected': option.value === value,
            },
            option.label,
          ),
        ),
      ),
  },
});

test('WorkersSubBar compresses chrome to 2 rows with inline filter trigger and quick group switching', async () => {
  const { WorkersSubBar } = await import('./WorkersSubBar');
  const html = renderToStaticMarkup(
    React.createElement(WorkersSubBar, {
      facet: 'all',
      facetCounts: { all: 12, 'needs-you': 2 },
      kind: 'all',
      showsPanes: false,
      workerFilter: 'adhoc',
      workerFilterOptions: [
        { value: 'adhoc', label: 'Non-Farmslot 2' },
        { value: 'farmslot', label: 'Farmslot 1' },
        { value: 'all', label: 'All tmux 3' },
      ],
      sessionGroup: 'hierarchy',
      sessionQuery: 'repo:farm',
      searchError: '',
      onOpenFilters: () => {},
      onChangeWorkerFilter: () => {},
      onChangeSessionGroup: () => {},
      onChangeSessionQuery: () => {},
    }),
  );

  // Strictly 2 rows in sub-bar chrome (no stacked facet chip strip or stacked kind bar)
  assert.match(html, /data-testid="companion-sessions-subbar-row-1"/);
  assert.match(html, /data-testid="companion-sessions-subbar-row-2"/);
  assert.match(html, /data-testid="companion-sessions-search"/);
  assert.match(html, /data-testid="companion-sessions-search-clear"/);
  assert.match(html, /data-testid="companion-sessions-filter-trigger"/);
  assert.match(html, /data-testid="companion-sessions-filter-attention-dot"/);
  assert.doesNotMatch(html, /sessions-filter-all|sessions-kind-all/);

  // Tree, Repo, PR / Work, and Flat stay 1-tap accessible on row 2
  assert.match(html, /data-testid="companion-sessions-group-hierarchy"[^>]*>Tree</);
  assert.match(html, /data-testid="companion-sessions-group-project"[^>]*>Repo</);
  assert.match(html, /data-testid="companion-sessions-group-work"[^>]*>PR \/ Work</);
  assert.match(html, /data-testid="companion-sessions-group-flat"[^>]*>Flat</);

  // Pane view swaps row 2 to tmux pane scope options
  const panesHtml = renderToStaticMarkup(
    React.createElement(WorkersSubBar, {
      facet: 'tmux',
      facetCounts: { tmux: 3 },
      kind: 'all',
      showsPanes: true,
      workerFilter: 'adhoc',
      workerFilterOptions: [
        { value: 'adhoc', label: 'Non-Farmslot 2' },
        { value: 'farmslot', label: 'Farmslot 1' },
        { value: 'all', label: 'All tmux 3' },
      ],
      sessionGroup: 'hierarchy',
      sessionQuery: '',
      searchError: '',
      onOpenFilters: () => {},
      onChangeWorkerFilter: () => {},
      onChangeSessionGroup: () => {},
      onChangeSessionQuery: () => {},
    }),
  );
  assert.match(panesHtml, /Tmux 3/);
  assert.match(panesHtml, /Non-Farmslot 2/);
  assert.doesNotMatch(panesHtml, /companion-sessions-group-hierarchy/);
});

test('SessionGroupHeader renders collapsible chevron, active/total count, and attention badge', async () => {
  const { SessionGroupHeader, IdleShellsToggleRow } = await import('./WorkersListHeaders');

  const expanded = renderToStaticMarkup(
    React.createElement(SessionGroupHeader, {
      groupKey: 'repo:o/r',
      label: 'o/r',
      count: 4,
      activeCount: 2,
      attentionCount: 1,
      collapsed: false,
      onToggle: () => {},
    }),
  );
  assert.match(
    expanded,
    /data-testid="companion-sessions-group-repo:o\/r"[^>]*data-expanded="true"/,
  );
  assert.match(expanded, /data-icon="chevron-down"/);
  assert.match(expanded, /2\/4 active/);
  assert.match(expanded, /data-testid="companion-sessions-group-attention-repo:o\/r"/);
  assert.match(expanded, /1 need you/);

  const collapsed = renderToStaticMarkup(
    React.createElement(SessionGroupHeader, {
      groupKey: 'pr:o/r#42',
      label: 'o/r#42',
      count: 3,
      activeCount: 0,
      attentionCount: 0,
      collapsed: true,
      onToggle: () => {},
    }),
  );
  assert.match(
    collapsed,
    /data-testid="companion-sessions-group-pr:o\/r#42"[^>]*data-expanded="false"/,
  );
  assert.match(collapsed, /data-icon="chevron-forward"/);
  assert.match(collapsed, /0\/3 active/);
  assert.doesNotMatch(collapsed, /companion-sessions-group-attention-/);

  const revealPill = renderToStaticMarkup(
    React.createElement(IdleShellsToggleRow, {
      hiddenCount: 3,
      hiding: true,
      onToggle: () => {},
    }),
  );
  assert.match(revealPill, /data-testid="sessions-reveal-idle-shells"/);
  assert.match(revealPill, /data-icon="eye-outline"/);
  assert.match(revealPill, /3 idle shells hidden · Show/);

  const hidePill = renderToStaticMarkup(
    React.createElement(IdleShellsToggleRow, {
      hiddenCount: 3,
      hiding: false,
      onToggle: () => {},
    }),
  );
  assert.match(hidePill, /data-icon="eye-off-outline"/);
  assert.match(hidePill, /Showing 3 idle shells · Hide/);
});
