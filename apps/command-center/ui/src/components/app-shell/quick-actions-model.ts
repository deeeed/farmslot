import type { FeatureFlagsMap } from '@farmslot/protocol';

import type { HiddenToolbarAction } from '../../utils/toolbar-actions.js';
import { isShellRouteEnabled, SHELL_NAV_ITEMS, type ShellRoute } from '../app-shell-nav-model.js';

export interface QuickActionItem {
  id: string;
  label: string;
  icon: string;
  /** Hash to open; absent for the Co-Pilot overlay action. */
  href?: string;
  badge?: number;
  kbd?: string;
  tier: 'primary' | 'hidden-control' | 'overflow';
  /** Set for controls Interface & Toolbar hid from the chat header or drawer. */
  reveal?: HiddenToolbarAction['control'];
}

export interface QuickActionsInput {
  featureFlags: Readonly<FeatureFlagsMap>;
  /** Needs You urgent count, badged on the Needs You entry. */
  needsYouCount: number;
  /** Whether the Co-Pilot overlay can open on the current route. */
  copilotOverlayAvailable: boolean;
  /** The primary Co-Pilot's persona name (`copilotDisplayName`), e.g. `lead`. */
  copilotLabel?: string;
  /** Controls the density preset hides here; listed so they stay one click away. */
  hiddenControls?: readonly HiddenToolbarAction[];
  /** Key hint of the Co-Pilot drawer shortcut, such as `⌘J`. */
  copilotShortcut?: string;
}

const PRIMARY_ROUTES: readonly { route: ShellRoute; href: string }[] = [
  { route: 'dispatch', href: '#dispatch' },
  { route: 'decisions', href: '#decisions' },
  { route: 'config', href: '#settings' },
];

/** `✦` launcher contents: Co-Pilot first, then Dispatch / Needs You / Settings, then overflow. */
export function quickActionItems(input: QuickActionsInput): QuickActionItem[] {
  const items: QuickActionItem[] = [];
  if (input.copilotOverlayAvailable) {
    items.push({
      id: 'copilot',
      label: input.copilotLabel || 'Co-Pilot',
      icon: '✦',
      kbd: input.copilotShortcut,
      tier: 'primary',
    });
  }
  for (const { route, href } of PRIMARY_ROUTES) {
    const nav = SHELL_NAV_ITEMS.find((item) => item.route === route);
    if (!nav) continue;
    items.push({
      id: route,
      label: nav.label,
      icon: nav.icon,
      href,
      tier: 'primary',
      ...(route === 'decisions' && input.needsYouCount > 0 ? { badge: input.needsYouCount } : {}),
    });
  }
  for (const hidden of input.hiddenControls ?? []) {
    items.push({
      id: `reveal-${hidden.control}`,
      label: hidden.label,
      icon: '+',
      tier: 'hidden-control',
      reveal: hidden.control,
    });
  }
  for (const nav of SHELL_NAV_ITEMS) {
    const overflow = nav.route === 'devices' || nav.maturity === 'alpha';
    if (!overflow || !isShellRouteEnabled(nav.route, input.featureFlags)) continue;
    items.push({
      id: nav.route,
      label: nav.label,
      icon: nav.icon,
      href: `#${nav.route}`,
      tier: 'overflow',
    });
  }
  items.push({
    id: 'interface',
    label: 'Interface & Toolbar',
    icon: '~',
    href: '#config/interface',
    tier: 'overflow',
  });
  return items;
}
