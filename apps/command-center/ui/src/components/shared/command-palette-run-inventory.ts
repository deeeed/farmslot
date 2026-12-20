import type { ShellRoute } from '../app-shell-nav-model.js';

import type { CommandPaletteItem } from './command-palette-model.js';

/** The run list's palette entry; it lives inside Sessions, so it has no sidebar item to derive. */
export function runInventoryItem(route: ShellRoute | undefined): CommandPaletteItem {
  return {
    id: 'nav:runs',
    category: 'Navigation',
    title: 'Runs',
    subtitle: 'Active and completed run pipelines',
    icon: '@',
    ...(route === 'runs' ? { badge: 'Current', badgeTone: 'accent' as const } : {}),
    keywords: ['runs', 'jobs', 'pipelines', 'history'],
    href: '#sessions?kind=run',
  };
}
