import type { ViewStateField } from '@farmslot/protocol';
import { SESSION_OUTLINE_FIELDS } from '@farmslot/protocol/client-cache';

import { browserViewState, viewBinding, ViewStateBindings } from '../../../utils/view-state.js';
import { nativeWorkerAttemptKey } from '../native-worker-target.js';

import type { NativeSessionViewState } from './native-session-view-state.js';
import { selectSubagentView } from './native-session-view-subagent-effects.js';
import {
  scopedSubagentSelectionField,
  standaloneSubagentScope,
} from './native-session-view-subagent-url.js';
import { disclosureFields, restoredFolds } from './native-session-view-types.js';

/**
 * The subagent shown in place of the parent timeline, bound to the worker attempt or standalone
 * session it was chosen in: another attempt on the same page opens on its Parent.
 */
export function subagentSelectionField(
  host: NativeSessionViewState,
  sessionId = host.selectedId,
  executionNodeId = host.selectedNodeId,
): ViewStateField<string> {
  const scope = host.worker
    ? nativeWorkerAttemptKey(host.worker)
    : standaloneSubagentScope(executionNodeId, sessionId);
  return scopedSubagentSelectionField(scope);
}

/**
 * The URL-backed display choices of one native session view: open folds, expanded messages and
 * turn files, and the subagent shown in place of the parent. A compact chat that is not a worker
 * view leaves the page URL to its host screen.
 */
export function nativeSessionViewBindings(host: NativeSessionViewState): ViewStateBindings {
  const suppressed = () => host.compact && !host.worker;
  return new ViewStateBindings(host, [
    viewBinding(
      disclosureFields.folds,
      () =>
        suppressed()
          ? browserViewState.get(disclosureFields.folds)
          : Object.fromEntries(host.foldOpen),
      (values) => {
        if (!suppressed()) host.foldOpen = restoredFolds(values);
      },
    ),
    viewBinding(
      disclosureFields.messages,
      () =>
        suppressed() ? browserViewState.get(disclosureFields.messages) : [...host.expandedMessages],
      (value) => {
        if (!suppressed()) host.expandedMessages = new Set(value);
      },
    ),
    viewBinding(
      disclosureFields.files,
      () => (suppressed() ? browserViewState.get(disclosureFields.files) : [...host.openTurnFiles]),
      (value) => {
        if (!suppressed()) host.openTurnFiles = new Set(value);
      },
    ),
    ...(['tab', 'term'] as const).map((choice) =>
      viewBinding<string>(
        SESSION_OUTLINE_FIELDS[choice],
        () =>
          suppressed()
            ? browserViewState.get(SESSION_OUTLINE_FIELDS[choice])
            : host.outlineChoices[choice],
        (value) => {
          if (!suppressed()) host.outlineChoices = { ...host.outlineChoices, [choice]: value };
        },
      ),
    ),
    viewBinding(
      SESSION_OUTLINE_FIELDS.hiddenKinds,
      () =>
        suppressed()
          ? browserViewState.get(SESSION_OUTLINE_FIELDS.hiddenKinds)
          : host.outlineChoices.hiddenKinds,
      (hiddenKinds) => {
        if (!suppressed()) host.outlineChoices = { ...host.outlineChoices, hiddenKinds };
      },
    ),
    // Back and Forward move between Parent and subagents; the parent keeps its own scroll.
    viewBinding(
      () => subagentSelectionField(host),
      () =>
        suppressed()
          ? browserViewState.get(subagentSelectionField(host))
          : (host.subagentView?.id ?? ''),
      (id) => {
        if (!suppressed()) selectSubagentView(host, id || undefined);
      },
    ),
  ]);
}
