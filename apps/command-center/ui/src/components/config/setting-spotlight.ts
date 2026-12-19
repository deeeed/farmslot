import type { ReactiveController, ReactiveControllerHost } from 'lit';

import {
  type SettingsSectionId,
  settingsSectionRoute,
  type SettingsTarget,
  settingsTargetForRoute,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { buildHash, navigateHash, parseHashRoute } from '../../utils/url-state.js';

export const SETTING_SPOTLIGHT_MS = 2_500;
const SPOTLIGHT_ATTRIBUTE = 'data-setting-spotlight';

/** The outline carries the highlight on its own, so Reduce Motion only drops the pulse. */
export const SETTING_SPOTLIGHT_CSS = `
  [${SPOTLIGHT_ATTRIBUTE}] {
    outline: 2px solid ${colors.accent};
    outline-offset: 4px;
    border-radius: 4px;
    animation: setting-spotlight-pulse 0.8s ease-in-out 3;
  }
  @keyframes setting-spotlight-pulse {
    50% { background: ${colors.accent}33; box-shadow: 0 0 0 8px ${colors.accent}22; }
  }
  @media (prefers-reduced-motion: reduce) {
    [${SPOTLIGHT_ATTRIBUTE}] { animation: none; background: ${colors.accent}1a; }
  }
`;

export function settingsTargetForHash(hash: string = location.hash): SettingsTarget | null {
  const { route, params } = parseHashRoute(hash);
  return settingsTargetForRoute(route, params);
}

/** `#config?setting=…` on the tab that renders the named setting, or `null` when already there. */
export function settingsTabRedirect(hash: string = location.hash): string | null {
  const { route, params } = parseHashRoute(hash);
  const target = settingsTargetForRoute(route, params);
  const tab = target && settingsSectionRoute(target.section);
  return tab && tab !== route ? buildHash(tab, params) : null;
}

type SpotlightElement = Pick<
  HTMLElement,
  'dataset' | 'focus' | 'removeAttribute' | 'scrollIntoView' | 'setAttribute' | 'tabIndex'
>;

interface SpotlightRoot {
  querySelector(selector: string): SpotlightElement | null;
}

/** The exact setting row, or its section when this surface has no such row. */
export function findSettingElement(
  root: SpotlightRoot,
  { section, setting }: SettingsTarget,
): SpotlightElement | null {
  return (
    (setting ? root.querySelector(`[data-setting-id="${setting}"]`) : null) ??
    root.querySelector(`[data-settings-section="${section}"]`)
  );
}

export interface SettingSpotlightOptions {
  /** Sections this component renders; targets in other sections belong to other components. */
  sections: readonly SettingsSectionId[];
  enabled?: () => boolean;
}

type SettingSpotlightHost = ReactiveControllerHost & { readonly renderRoot: SpotlightRoot };

/** Scrolls to and briefly highlights the setting a `#config` deep link names. */
export class SettingSpotlightController implements ReactiveController {
  private pending = false;
  private frame = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private lit?: SpotlightElement;

  constructor(
    private readonly host: SettingSpotlightHost,
    private readonly options: SettingSpotlightOptions,
  ) {
    host.addController(this);
  }

  hostConnected(): void {
    this.pending = true;
    window.addEventListener('hashchange', this.arm);
    window.addEventListener('card-navigate', this.onCardNavigate);
  }

  hostDisconnected(): void {
    window.removeEventListener('hashchange', this.arm);
    window.removeEventListener('card-navigate', this.onCardNavigate);
    cancelAnimationFrame(this.frame);
    this.clear();
  }

  hostUpdated(): void {
    if (!this.pending) return;
    const redirect = settingsTabRedirect();
    if (redirect) {
      // The shell switches tabs on the `hashchange` this sends, which also arms this again.
      navigateHash(redirect, 'replace-route');
      return;
    }
    const target = settingsTargetForHash();
    if (!target || !this.options.sections.includes(target.section) || !this.enabled) {
      this.pending = false;
      return;
    }
    // Still loading: a later update renders the section.
    if (!findSettingElement(this.host.renderRoot, target)) return;
    this.pending = false;
    // Sibling sections above this one finish their first render before the next frame.
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => {
      const element = findSettingElement(this.host.renderRoot, target);
      if (element) this.spotlight(element, element.dataset.settingId !== undefined);
    });
  }

  private get enabled(): boolean {
    return this.options.enabled?.() ?? true;
  }

  private readonly arm = (): void => {
    this.pending = true;
    this.host.requestUpdate();
  };

  /** Reopening the current link leaves the hash unchanged, so no `hashchange` follows. */
  private readonly onCardNavigate = (): void => {
    const before = location.hash;
    queueMicrotask(() => {
      if (location.hash === before) this.arm();
    });
  };

  private spotlight(element: SpotlightElement, isRow: boolean): void {
    this.clear();
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    element.scrollIntoView({
      block: isRow ? 'center' : 'start',
      behavior: reduced ? 'auto' : 'smooth',
    });
    element.setAttribute(SPOTLIGHT_ATTRIBUTE, '');
    // Keyboard and screen-reader users land on the setting too.
    element.tabIndex = -1;
    element.focus({ preventScroll: true });
    this.lit = element;
    this.timer = setTimeout(() => this.clear(), SETTING_SPOTLIGHT_MS);
  }

  private clear(): void {
    clearTimeout(this.timer);
    this.lit?.removeAttribute(SPOTLIGHT_ATTRIBUTE);
    this.lit = undefined;
  }
}
