// The one-press choices of New Chat and the session header: the node, and tool approvals.
import { html, nothing } from 'lit';

import {
  type NativeApprovalMode,
  type NativeSessionInfo,
  recordedApprovalMode,
} from '@farmslot/protocol';

import { getState } from '../../../state.js';
import { launchNodeId } from '../../../utils/launch-memory.js';
import { renderChoiceButtons } from '../../shared/planning-choice-buttons.js';
import { launchNodes, shownNodeId } from '../native-launch-nodes.js';
import type { NativePickerNode } from '../native-workspace-picker-model.js';

import { chooseLaunchNode } from './native-session-view-launch-memory.js';
import { resolveLaunchChoices } from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

const APPROVAL_MODES: readonly NativeApprovalMode[] = ['ask', 'bypass'];

/** The gateway's own machine by its name, unless another row already has that name. */
function nodeLabel(node: NativePickerNode, nodes: readonly NativePickerNode[]): string {
  if (node.id !== 'local' || node.label !== 'local') return node.label;
  const name = launchNodeId(node.id);
  return nodes.some((other) => other.label === name) ? node.label : name;
}

export function renderLaunchNodeButtons(host: NativeSessionViewState) {
  const source = {
    executionNodeId: host.executionNodeId,
    choices: resolveLaunchChoices(host),
    catalogNodes: host.catalog?.executionNodes ?? [],
    unavailableNodes: host.unavailableNodes,
  };
  const nodes = launchNodes(source, getState().globalFilters.machines);
  // One node is no choice, and the picker names it; with no choices only this says it is offline.
  if (nodes.length < (source.choices.length ? 2 : 1)) return nothing;
  const unavailable = nodes.filter((node) => !node.available);
  return renderChoiceButtons({
    options: nodes.map((node) => node.id),
    value: shownNodeId(source),
    labels: Object.fromEntries(nodes.map((node) => [node.id, nodeLabel(node, nodes)])),
    hints: Object.fromEntries(unavailable.map((node) => [node.id, 'unavailable'])),
    titles: Object.fromEntries(unavailable.map((node) => [node.id, node.unavailableReason ?? ''])),
    unavailable: unavailable.map((node) => node.id),
    ariaLabel: 'Node',
    keys: true,
    testId: 'native-launch-node',
    disabled: host.busy,
    onSelect: (nodeId) => chooseLaunchNode(host, nodeId),
  });
}

export function renderApprovalModeControl(
  host: NativeSessionViewState,
  session?: NativeSessionInfo,
) {
  if (host.fixedTarget) {
    return html`<span class="meta">Tool policy follows the Co-Pilot launch confirmation.</span>`;
  }
  if (host.worker) return nothing;
  const pending = session?.approvalModePending;
  const selected = pending ?? (session ? recordedApprovalMode(session) : host.approvalMode);
  return html`<div class="launch-field approval-mode">
      <span>Tool approvals</span>
      ${renderChoiceButtons({
        options: APPROVAL_MODES,
        value: selected,
        labels: { ask: 'Ask', bypass: 'Bypass / yolo' },
        titles: {
          ask: 'Prompt before running shell or file-modifying tools',
          bypass: 'Run tools automatically without confirmation prompts',
        },
        ariaLabel: 'Tool approvals',
        keys: true,
        testId: 'native-approval-mode',
        disabled: session
          ? !host.canChangeApprovalMode || !session.capabilities.approvalModes
          : host.busy,
        onSelect: (mode) => {
          if (mode === selected) return;
          if (session) void host.setApprovalMode(mode);
          else {
            host.approvalMode = mode;
            host.syncLaunchUrl();
          }
        },
      })}
    </div>
    ${session && pending && !host.currentApprovalAcknowledgement
      ? html`<span class="meta">Approval change unconfirmed. Retry before sending.</span>
          <button
            data-testid="native-approval-retry"
            ?disabled=${!host.canChangeApprovalMode}
            @click=${() => void host.setApprovalMode(pending)}
          >
            Retry approval change
          </button>`
      : nothing}
    ${session && !session.capabilities.approvals
      ? html`<span class="meta">This runner's native tools do not request approval.</span>`
      : nothing}`;
}
