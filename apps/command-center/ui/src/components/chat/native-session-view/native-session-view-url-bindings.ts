import { browserViewState, viewBinding, ViewStateBindings } from '../../../utils/view-state.js';

import type { NativeSessionViewState } from './native-session-view-state.js';
import { selectSubagentView } from './native-session-view-subagent-effects.js';
import { disclosureFields, restoredFolds } from './native-session-view-types.js';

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
    // Back and Forward move between Parent and subagents; the parent keeps its own scroll.
    viewBinding(
      disclosureFields.subagent,
      () =>
        suppressed()
          ? browserViewState.get(disclosureFields.subagent)
          : (host.subagentView?.id ?? ''),
      (id) => {
        if (!suppressed()) selectSubagentView(host, id || undefined);
      },
    ),
  ]);
}
