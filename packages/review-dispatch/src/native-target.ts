import {
  type NativeProfileReference,
  type NativeRunnerOption,
  type NativeSessionCatalogResult,
  type NativeSessionInfo,
  type NativeSessionSetModelParams,
  type ReviewSelection,
} from '@farmslot/protocol';
import type { NativeSessionRolloverTarget } from '@farmslot/protocol/native-session-models';

import { catalogForNativeRunners } from './catalog.js';
import { nativeLaunchModelSelection } from './native-launch.js';
import { ReviewDispatchViewModel } from './view-model.js';

/** What the pickers read; without `sessionTargets` the gateway is too old to offer them. */
type TargetCatalog = Pick<NativeSessionCatalogResult, 'runners' | 'sessionTargets'> | undefined;

type TargetSession = Pick<NativeSessionInfo, 'runner' | 'executionNodeId'> &
  Partial<Pick<NativeSessionInfo, 'model' | 'effort'>>;

function targetPicker(
  runners: readonly NativeRunnerOption[],
  session: TargetSession,
  runner: string,
): ReviewDispatchViewModel | undefined {
  const catalog = catalogForNativeRunners(runners, undefined, session.executionNodeId);
  const option = catalog.runners.find((entry) => entry.id === runner);
  if (!option) return undefined;
  const same = runner === session.runner;
  return new ReviewDispatchViewModel({
    context: { allowedActions: ['chat'] },
    catalog,
    sequence: [
      {
        runner,
        model: same ? nativeLaunchModelSelection(option, session.model) : null,
        effort:
          same && session.effort && option.efforts.includes(session.effort) ? session.effort : null,
        mode: 'cold',
      },
    ],
  });
}

/** The model and effort choices of the session's own runner, on what it uses now. */
export function nativeModelPicker(
  catalog: TargetCatalog,
  session: TargetSession,
): ReviewDispatchViewModel | undefined {
  if (!catalog?.sessionTargets) return undefined;
  return targetPicker(
    catalog.runners.filter((entry) => entry.runner === session.runner),
    session,
    session.runner,
  );
}

/** Every runner of the session's node, starting on another one than its own. */
export function nativeContinuePicker(
  catalog: TargetCatalog,
  session: TargetSession,
): ReviewDispatchViewModel | undefined {
  if (!catalog?.sessionTargets) return undefined;
  const other = catalog.runners.find((entry) => entry.runner !== session.runner);
  return other && targetPicker(catalog.runners, session, other.runner);
}

/** Only what the reader changed from `initial`, so an untouched setting is never rewritten. */
export function nativeModelChange(
  initial: Pick<ReviewSelection, 'model' | 'effort'>,
  selection: Pick<ReviewSelection, 'model' | 'effort'>,
): Pick<NativeSessionSetModelParams, 'model' | 'effort'> | undefined {
  const change = {
    ...(selection.model !== initial.model ? { model: selection.model } : {}),
    ...(selection.effort !== initial.effort ? { effort: selection.effort } : {}),
  };
  return Object.keys(change).length ? change : undefined;
}

/** The picked runner, with the account profile chosen for it, as a rollover target. */
export function nativeRolloverTarget(
  runners: readonly NativeRunnerOption[],
  selection: Pick<ReviewSelection, 'runner' | 'model' | 'effort'>,
  profile?: Pick<NativeProfileReference, 'profileId' | 'accountContextId'>,
): NativeSessionRolloverTarget {
  const modes = runners.find((entry) => entry.runner === selection.runner)?.modes;
  return {
    runner: selection.runner,
    ...(selection.model ? { model: selection.model } : {}),
    ...(selection.effort ? { effort: selection.effort } : {}),
    ...(profile
      ? {
          profile: { profileId: profile.profileId, accountContextId: profile.accountContextId },
        }
      : {}),
    ...(modes ? { modes } : {}),
  };
}

/** Whether the session's node can run a named account profile. */
export function nativeNodeSupportsProfiles(
  catalog: Pick<NativeSessionCatalogResult, 'contexts'> | undefined,
  executionNodeId: string,
): boolean {
  return Boolean(
    catalog?.contexts.some(
      (context) =>
        (context.executionNodeId ?? 'local') === executionNodeId && context.supportsProfiles,
    ),
  );
}
