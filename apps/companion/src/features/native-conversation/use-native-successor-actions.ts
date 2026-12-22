import { useRouter } from 'expo-router';
import { useMemo } from 'react';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { nativeSessionHref } from '../../lib/sessions-screen';

import type { NativeConversationParams } from './use-native-conversation-controller';

/** Ways on from the session on screen to another one: a blank start here, and a rollover. */
export function useNativeSuccessorActions({
  params,
  selected,
  embedded,
  readOnly,
  copilot,
}: {
  params: NativeConversationParams;
  selected: NativeSessionInfo | undefined;
  embedded: boolean;
  readOnly: boolean;
  copilot: boolean;
}) {
  const router = useRouter();
  const onNewSessionHere = useMemo(() => {
    if (params.runId || !selected || selected.workerManaged) return undefined;
    const prefillModel = selected.observedModel ?? selected.model;
    return () =>
      router.push({
        pathname: '/native',
        params: {
          executionNodeId: selected.executionNodeId,
          prefillCwd: selected.cwd,
          prefillRunner: selected.runner,
          ...(prefillModel ? { prefillModel } : {}),
        },
      });
  }, [params.runId, router, selected]);
  const onRolledOver = useMemo(() => {
    // The Co-Pilot rolls itself over, and a run view's session belongs to its run.
    if (!params.sessionId || params.runId || embedded || readOnly || copilot) return undefined;
    // Replaces this screen: Back should not lead to the session that just closed.
    return (successor: NativeSessionInfo) => router.replace(nativeSessionHref(successor));
  }, [copilot, embedded, params.runId, params.sessionId, readOnly, router]);
  return { onNewSessionHere, onRolledOver };
}
