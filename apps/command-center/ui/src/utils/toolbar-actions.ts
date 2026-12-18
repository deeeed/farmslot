import type { ReactiveController, ReactiveControllerHost } from 'lit';

import type { UiToolbarControl, UiToolbarControls } from './ui-preferences-storage.js';

/** Window event asking the open chat view to reveal (and where useful, open) a hidden control. */
export const TOOLBAR_REVEAL_EVENT = 'farmslot:toolbar-reveal';

/** Chat-header controls that Interface & Toolbar can hide and Quick Actions / ⌘K can reveal. */
export type ChatToolbarControl = Extract<
  UiToolbarControl,
  'workspace' | 'livePlan' | 'skills' | 'linkedWork' | 'contextMeter'
>;

const CHAT_TOOLBAR_CONTROLS: readonly ChatToolbarControl[] = [
  'workspace',
  'livePlan',
  'skills',
  'linkedWork',
  'contextMeter',
];

function isChatToolbarControl(value: unknown): value is ChatToolbarControl {
  return CHAT_TOOLBAR_CONTROLS.some((control) => control === value);
}

const CHAT_TOOLBAR_LABELS: Readonly<Record<ChatToolbarControl, string>> = {
  workspace: 'Open Workspace',
  livePlan: 'Show Live Plan',
  skills: 'Show Skills',
  linkedWork: 'Show Linked Work',
  contextMeter: 'Show Context & Cost meter',
};

export interface HiddenToolbarAction {
  control: ChatToolbarControl | 'quickSidekick';
  label: string;
}

/**
 * Hidden controls that Quick Actions and ⌘K offer instead: chat controls while the main view is a
 * `#native` chat (the one view a reveal targets), and Quick sidekick wherever the drawer can open.
 */
export function hiddenToolbarActions(
  controls: UiToolbarControls,
  context: { chatOpen: boolean; copilotDrawerAvailable: boolean },
): HiddenToolbarAction[] {
  const actions: HiddenToolbarAction[] = [];
  if (context.chatOpen) {
    for (const control of CHAT_TOOLBAR_CONTROLS) {
      if (!controls[control]) actions.push({ control, label: CHAT_TOOLBAR_LABELS[control] });
    }
  }
  if (context.copilotDrawerAvailable && !controls.quickSidekick) {
    actions.push({ control: 'quickSidekick', label: 'Quick sidekick' });
  }
  return actions;
}

export function requestToolbarReveal(control: ChatToolbarControl): void {
  window.dispatchEvent(new CustomEvent(TOOLBAR_REVEAL_EVENT, { detail: { control } }));
}

/** Preference visibility plus anything revealed for this view (a reveal never edits the preset). */
export function withRevealedControls(
  controls: UiToolbarControls,
  revealed: ReadonlySet<ChatToolbarControl>,
): UiToolbarControls {
  const merged = { ...controls };
  for (const control of revealed) merged[control] = true;
  return merged;
}

/** Collects reveal requests for the shell's main chat view and re-renders it. */
export class ToolbarRevealController implements ReactiveController {
  readonly revealed = new Set<ChatToolbarControl>();
  private readonly onReveal = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    const control: unknown = event.detail?.control;
    if (!isChatToolbarControl(control) || !this.accepts()) return;
    this.revealed.add(control);
    this.onRevealed(control);
    this.host.requestUpdate();
  };

  constructor(
    private readonly host: ReactiveControllerHost,
    private readonly onRevealed: (control: ChatToolbarControl) => void,
    /** Only the view the launchers represent reacts; drawer and sidekick chats ignore reveals. */
    private readonly accepts: () => boolean,
  ) {
    host.addController(this);
  }

  hostConnected(): void {
    window.addEventListener(TOOLBAR_REVEAL_EVENT, this.onReveal);
  }

  hostDisconnected(): void {
    window.removeEventListener(TOOLBAR_REVEAL_EVENT, this.onReveal);
  }
}
