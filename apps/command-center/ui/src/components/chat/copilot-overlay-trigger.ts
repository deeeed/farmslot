import type { ShellRoute } from '../app-shell-nav-model.js';

export interface CopilotOverlayVisibilityInput {
  workspaceAccess: 'farm' | 'native' | 'none';
  route: ShellRoute;
  devCaptureMode?: boolean;
  copilotOverlayEnabled?: boolean;
}

export function shouldShowCopilotOverlayTrigger(input: CopilotOverlayVisibilityInput): boolean {
  if (input.copilotOverlayEnabled === false) return false;
  if (input.workspaceAccess !== 'farm') return false;
  if (input.devCaptureMode) return false;
  if (input.route === 'copilot' || input.route === 'onboarding') return false;
  return true;
}
