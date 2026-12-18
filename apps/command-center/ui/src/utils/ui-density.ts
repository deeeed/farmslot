import type { ReactiveController, ReactiveControllerHost } from 'lit';

import { getResourceNativeOwnerId, getResourceWorkspaceKey } from '../resource-cache.js';

import { type ChatToolbarControl, withRevealedControls } from './toolbar-actions.js';
import {
  readUiDensityPreferences,
  resolveDispatchPreferenceScope,
  UI_DENSITY_PREF_CHANGED,
  type UiDensityPreferences,
} from './ui-preferences-storage.js';

/** Principal-scoped key for browser UI preferences (falls back to the workspace key). */
export function currentUiPreferenceScope(): string | undefined {
  return resolveDispatchPreferenceScope(getResourceNativeOwnerId(), getResourceWorkspaceKey());
}

export function readCurrentUiDensity(): UiDensityPreferences {
  return readUiDensityPreferences(currentUiPreferenceScope());
}

/** The chat header's effective controls: the saved preset plus this view's reveals. */
export function readChatToolbarControls(revealed: ReadonlySet<ChatToolbarControl>) {
  return withRevealedControls(readCurrentUiDensity().controls, revealed);
}

/** Re-renders its host whenever Interface & Toolbar preferences change (any tab or view). */
export class UiDensityController implements ReactiveController {
  private readonly onChange = () => this.host.requestUpdate();
  private readonly onStorage = (event: StorageEvent) => {
    if (event.key?.startsWith('farmslot:ui-density')) this.host.requestUpdate();
  };

  constructor(private readonly host: ReactiveControllerHost) {
    host.addController(this);
  }

  get value(): UiDensityPreferences {
    return readCurrentUiDensity();
  }

  hostConnected(): void {
    window.addEventListener(UI_DENSITY_PREF_CHANGED, this.onChange);
    window.addEventListener('storage', this.onStorage);
  }

  hostDisconnected(): void {
    window.removeEventListener(UI_DENSITY_PREF_CHANGED, this.onChange);
    window.removeEventListener('storage', this.onStorage);
  }
}
