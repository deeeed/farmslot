import { useMemo, useReducer, useState } from 'react';
import { Pressable, Text } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeSessionRolloverTarget } from '@farmslot/protocol/native-session-models';
import {
  nativeContinuePicker,
  nativeNodeSupportsProfiles,
  nativeRolloverTarget,
} from '@farmslot/review-dispatch';

import { ReviewDispatchPicker } from '../../review-dispatch/ReviewDispatchPicker';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import { useNativeProfileSelection } from '../use-native-profile-selection';
import { useNativeTargetCatalog } from '../use-native-target-catalog';

import { NativeProfilePicker } from './NativeProfilePicker';

/** The choice of another runner for a rollover. Off, the successor keeps the session's own. */
export function useContinuationTarget(session: NativeSessionInfo, visible: boolean) {
  const [elsewhere, setElsewhere] = useState(false);
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const catalog = useNativeTargetCatalog(visible).data;
  const runners = catalog?.runners;
  const { runner, executionNodeId } = session;
  const picker = useMemo(
    () => runners && nativeContinuePicker(runners, { runner, executionNodeId }),
    [runners, runner, executionNodeId],
  );
  const selection = elsewhere ? picker?.selection : undefined;
  const profiles = useNativeProfileSelection({
    enabled: visible && Boolean(selection),
    node: executionNodeId,
    runner: selection?.runner ?? '',
    supported: nativeNodeSupportsProfiles(catalog, executionNodeId),
  });
  const target: NativeSessionRolloverTarget | undefined =
    selection && runners
      ? nativeRolloverTarget(runners, selection, profiles.viewModel.selected)
      : undefined;
  return {
    offered: Boolean(picker),
    choose: () => setElsewhere(true),
    picker: elsewhere ? picker : undefined,
    profiles,
    target,
    /** The choice can start: complete, and its account checked. */
    ready: !elsewhere || Boolean(target && picker?.valid && profiles.viewModel.ready),
    changed: rerender,
  };
}

/** The way to another runner, then its model, effort and account. */
export function ContinuationTarget({
  continuation: { offered, choose, picker, profiles, changed },
  fixed,
}: {
  continuation: ReturnType<typeof useContinuationTarget>;
  /** An attempt began: its plan holds the target, which the sheet names. */
  fixed: boolean;
}) {
  if (fixed) return null;
  if (picker)
    return (
      <>
        <ReviewDispatchPicker
          model={picker}
          review={false}
          discover={false}
          testID="companion-native-continue"
          onChange={changed}
        />
        <NativeProfilePicker {...profiles} disabled={false} />
      </>
    );
  if (!offered) return null;
  return (
    <Pressable
      testID="companion-native-session-rollover-elsewhere"
      accessibilityRole="button"
      style={styles.button}
      onPress={choose}
    >
      <Text style={styles.buttonText}>Continue in another runner</Text>
    </Pressable>
  );
}
