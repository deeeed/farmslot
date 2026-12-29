import type { WorkspaceAccess } from '../../lib/workspace-access';

export const ONBOARDING_SLIDES = ['welcome', 'how-it-works', 'features'] as const;

export interface FirstRunInput {
  access: WorkspaceAccess;
  profileCount: number;
  /** Null while the saved answer is still being read. */
  onboardingSeen: boolean | null;
  storeScreenshotMode: boolean;
}

/**
 * Where a launch without any saved gateway goes. `null`: not a first run, so the workspace home
 * decides. `pending`: wait for the saved answer instead of flashing the intro.
 */
export function firstRunDestination({
  access,
  profileCount,
  onboardingSeen,
  storeScreenshotMode,
}: FirstRunInput): '/onboarding' | '/connection' | 'pending' | null {
  if (storeScreenshotMode || access !== 'none' || profileCount > 0) return null;
  if (onboardingSeen === null) return 'pending';
  return onboardingSeen ? '/connection' : '/onboarding';
}

/** The slide a horizontal offset rests on, clamped so an overscroll keeps a valid slide. */
export function slideIndexForOffset(offsetX: number, pageWidth: number): number {
  if (pageWidth <= 0) return 0;
  const index = Math.round(offsetX / pageWidth);
  return Math.min(ONBOARDING_SLIDES.length - 1, Math.max(0, index));
}

const INTRO_ROUTES = new Set(['/onboarding', '/setup-guide', '/preview']);
const CONNECTION_ROUTES = new Set(['/connection', '/pair']);

/** Co-Pilot and quick actions need a gateway, and their button would cover the setup controls. */
export function setupHidesQuickActions(pathname: string, access: WorkspaceAccess): boolean {
  return INTRO_ROUTES.has(pathname) || (access === 'none' && CONNECTION_ROUTES.has(pathname));
}
