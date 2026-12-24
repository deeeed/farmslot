import type { GatewayWorkspaceAccess } from '@farmslot/protocol';

import {
  sectionForHash,
  type SectionRouteMemory,
  sectionRouteMemory,
  TOP_LEVEL_SECTIONS,
} from '../../utils/section-route-memory.js';
import { type NavigationLinkState, prepareNavigationLink } from '../../utils/url-state.js';
import type { ShellRoute } from '../app-shell-nav-model.js';

export interface WorkspaceAnchorLike {
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}

export interface WorkspaceNavigationEventLike {
  type: string;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export function isPrimaryUnmodifiedClick(event: WorkspaceNavigationEventLike): boolean {
  return (
    event.type === 'click' &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

export function applyWorkspaceAnchorNavigation<TLink extends WorkspaceAnchorLike>(input: {
  link: TLink;
  event: WorkspaceNavigationEventLike;
  navigationLinks: WeakMap<TLink, NavigationLinkState>;
  currentHash: string;
  currentHref: string;
  workspaceAccess: GatewayWorkspaceAccess;
  scope: string;
  memory?: SectionRouteMemory;
}): void {
  const { link, event, navigationLinks, currentHash, currentHref, workspaceAccess, scope } = input;
  if (link.hasAttribute('download')) return;
  const memory = input.memory ?? sectionRouteMemory;
  const rawSection = link.getAttribute('data-sidebar-section');
  const sidebarSection =
    rawSection && TOP_LEVEL_SECTIONS.has(rawSection as ShellRoute)
      ? (rawSection as ShellRoute)
      : undefined;
  let destinationHashOverride: string | undefined;
  if (workspaceAccess === 'farm') {
    if (sidebarSection) {
      const currentSection = sectionForHash(currentHash);
      if (currentSection && currentSection !== sidebarSection) {
        memory.record(currentHash, scope);
      }
      destinationHashOverride = memory.resolveSidebarTarget(sidebarSection, currentHash, {
        scope,
        commitReset: isPrimaryUnmodifiedClick(event),
      });
    } else {
      memory.record(currentHash, scope);
    }
  }
  const state = prepareNavigationLink(
    link.getAttribute('href'),
    navigationLinks.get(link),
    currentHref || undefined,
    destinationHashOverride,
  );
  if (!state) {
    navigationLinks.delete(link);
    return;
  }
  navigationLinks.set(link, state);
  link.setAttribute('href', state.appliedHref);
}
