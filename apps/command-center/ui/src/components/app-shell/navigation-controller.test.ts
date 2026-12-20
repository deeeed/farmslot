import assert from 'node:assert/strict';
import test from 'node:test';

import { SectionRouteMemory } from '../../utils/section-route-memory.js';
import type { NavigationLinkState } from '../../utils/url-state.js';

import {
  applyWorkspaceAnchorNavigation,
  type WorkspaceAnchorLike,
  type WorkspaceNavigationEventLike,
} from './anchor-navigation.js';

class FakeAnchor implements WorkspaceAnchorLike {
  private readonly attrs = new Map<string, string>();

  constructor(href: string, sidebarSection?: string) {
    this.attrs.set('href', href);
    if (sidebarSection) this.attrs.set('data-sidebar-section', sidebarSection);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
}

function makeClickEvent(
  overrides: Partial<WorkspaceNavigationEventLike> = {},
): WorkspaceNavigationEventLike {
  return {
    type: overrides.type ?? 'click',
    button: overrides.button ?? 0,
    metaKey: overrides.metaKey ?? false,
    ctrlKey: overrides.ctrlKey ?? false,
    shiftKey: overrides.shiftKey ?? false,
    altKey: overrides.altKey ?? false,
  };
}

test('sidebar anchor navigation remembers section routes, merges current global filters, and resets on re-click', () => {
  const origin = 'http://localhost:5175';
  const scope = 'ws-test';
  const memory = new SectionRouteMemory({ storage: null, resolveScope: () => scope });
  const navigationLinks = new WeakMap<FakeAnchor, NavigationLinkState>();
  const sessionsLink = new FakeAnchor('#terminal', 'terminal');
  const fleetLink = new FakeAnchor('#fleet', 'fleet');

  let currentHash =
    '#fleet?group=project&q=box&projects=alpha&machines=m1&panels=sidebar&sidebarWidth=320';
  const currentHref = () => `${origin}/${currentHash}`;

  // 1. Leave Fleet for Sessions: records Fleet without global filters, carries global filters onto Sessions.
  applyWorkspaceAnchorNavigation({
    link: sessionsLink,
    event: makeClickEvent(),
    navigationLinks,
    currentHash,
    currentHref: currentHref(),
    workspaceAccess: 'farm',
    scope,
    memory,
  });
  assert.equal(
    new URL(sessionsLink.getAttribute('href')!).hash,
    '#terminal?panels=sidebar&sidebarWidth=320&projects=alpha&machines=m1',
  );
  assert.equal(memory.get('fleet', scope), '#fleet?group=project&q=box');

  // 2. Simulate user filtering the run inventory and changing global filter to projects=beta (clearing machines).
  currentHash =
    '#sessions?kind=run&runsTab=all&q=deploy&projects=beta&panels=sidebar&sidebarWidth=320';

  // 3. Click Fleet in sidebar: restores Fleet's last-visited params merged with CURRENT global filters!
  applyWorkspaceAnchorNavigation({
    link: fleetLink,
    event: makeClickEvent(),
    navigationLinks,
    currentHash,
    currentHref: currentHref(),
    workspaceAccess: 'farm',
    scope,
    memory,
  });
  assert.equal(
    new URL(fleetLink.getAttribute('href')!).hash,
    '#fleet?group=project&q=box&panels=sidebar&sidebarWidth=320&projects=beta',
  );
  assert.equal(memory.get('terminal', scope), '#sessions?kind=run&runsTab=all&q=deploy');

  // 4. Now on Fleet with restored params; Cmd-click / middle-click Fleet does NOT clear Fleet memory.
  currentHash = '#fleet?group=project&q=box&panels=sidebar&sidebarWidth=320&projects=beta';
  applyWorkspaceAnchorNavigation({
    link: fleetLink,
    event: makeClickEvent({ metaKey: true }),
    navigationLinks,
    currentHash,
    currentHref: currentHref(),
    workspaceAccess: 'farm',
    scope,
    memory,
  });
  assert.equal(memory.get('fleet', scope), '#fleet?group=project&q=box');

  applyWorkspaceAnchorNavigation({
    link: fleetLink,
    event: makeClickEvent({ type: 'auxclick', button: 1 }),
    navigationLinks,
    currentHash,
    currentHref: currentHref(),
    workspaceAccess: 'farm',
    scope,
    memory,
  });
  assert.equal(memory.get('fleet', scope), '#fleet?group=project&q=box');

  // 5. Primary click on active Fleet resets to clean #fleet (preserving global filters) and clears memory.
  applyWorkspaceAnchorNavigation({
    link: fleetLink,
    event: makeClickEvent(),
    navigationLinks,
    currentHash,
    currentHref: currentHref(),
    workspaceAccess: 'farm',
    scope,
    memory,
  });
  assert.equal(
    new URL(fleetLink.getAttribute('href')!).hash,
    '#fleet?panels=sidebar&sidebarWidth=320&projects=beta',
  );
  assert.equal(memory.get('fleet', scope), null);

  // 6. Non-sidebar link inside Fleet records current Fleet state and carries global filters.
  currentHash = '#fleet?group=resource&projects=beta';
  const detailLink = new FakeAnchor('#slot/slot-1');
  applyWorkspaceAnchorNavigation({
    link: detailLink,
    event: makeClickEvent(),
    navigationLinks,
    currentHash,
    currentHref: currentHref(),
    workspaceAccess: 'farm',
    scope,
    memory,
  });
  assert.equal(new URL(detailLink.getAttribute('href')!).hash, '#slot/slot-1?projects=beta');
  assert.equal(memory.get('fleet', scope), '#fleet?group=resource');
});
