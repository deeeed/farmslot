import type { ShellRoute } from '../app-shell-nav-model.js';
import type { PaletteShortcutEvent } from '../shared/command-palette-shortcut.js';

export interface CopilotOverlayVisibilityInput {
  workspaceAccess: 'farm' | 'native' | 'none';
  route: ShellRoute;
  devCaptureMode?: boolean;
  copilotOverlayEnabled?: boolean;
}

export function isCopilotOverlayShortcutKey(event: PaletteShortcutEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false;
  return event.key.toLowerCase() === 'j';
}

export function shouldShowCopilotOverlayTrigger(input: CopilotOverlayVisibilityInput): boolean {
  if (input.copilotOverlayEnabled === false) return false;
  if (input.workspaceAccess !== 'farm') return false;
  if (input.devCaptureMode) return false;
  if (input.route === 'copilot' || input.route === 'onboarding') return false;
  return true;
}
