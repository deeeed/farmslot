import {
  html,
  type ReactiveController,
  type ReactiveControllerHost,
  type TemplateResult,
} from 'lit';

import { ConfirmActionTimer } from '../shared/confirm-action-model.js';

/**
 * Two-click "Remove step" shared by lane cards and the step detail. The gateway re-checks that
 * the step has not started; a refusal surfaces through the board's own error line.
 */
export class WorkGraphStepRemovalController implements ReactiveController {
  private pending = '';
  private readonly timer = new ConfirmActionTimer({
    pendingConfirm: () => this.pending || null,
    setPendingConfirm: (next) => {
      this.pending = next ?? '';
      this.host.requestUpdate();
    },
  });

  constructor(
    private readonly host: ReactiveControllerHost,
    private readonly remove: (graphId: string, nodeId: string) => void,
  ) {
    host.addController(this);
  }

  hostDisconnected(): void {
    this.timer.clear();
  }

  isPending(graphId: string, nodeId: string): boolean {
    return this.pending === `${graphId}:${nodeId}`;
  }

  press(graphId: string, nodeId: string): void {
    this.timer.confirm(`${graphId}:${nodeId}`, () => this.remove(graphId, nodeId));
  }
}

export function renderRemoveStepButton(options: {
  title: string;
  pending: boolean;
  disabled: boolean;
  className: string;
  testId: string;
  onPress: () => void;
}): TemplateResult {
  return html`<button
    type="button"
    class=${options.className}
    data-testid=${options.testId}
    title="Take this step off the board. Its backlog item is kept, and later steps stop waiting for it."
    aria-label=${options.pending ? `Confirm removing ${options.title}` : `Remove ${options.title}`}
    ?disabled=${options.disabled}
    @click=${options.onPress}
  >
    ${options.pending ? 'Click again to remove' : 'Remove step'}
  </button>`;
}
