import { Redirect, useLocalSearchParams } from 'expo-router';

import { withViewState } from '../components/view-state';
import { NativeConversation } from '../features/native-conversation/NativeConversation';
import { type NativeConversationParams } from '../features/native-conversation/use-native-conversation-controller';
import { routeParamString } from '../features/workspace-shared/route-params';
import { useTabsBeneath } from '../hooks/useTabsBeneath';
import { useWorkspaceRenderAccess } from '../lib/use-workspace-render-access';
import { canOpenNativeConversation, workspaceHome } from '../lib/workspace-access';
import { useConnectionStore } from '../store/connection';

export function NativeConversationRoute() {
  const route = useLocalSearchParams();
  const profile = useConnectionStore((state) => state.activeProfileId);
  const access = useWorkspaceRenderAccess();
  useTabsBeneath(access === 'farm', 'home');
  const principalId = useConnectionStore((state) => state.principalId);
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const params: NativeConversationParams = {
    sessionId: routeParamString(route.sessionId),
    executionNodeId: routeParamString(route.executionNodeId),
    runId: routeParamString(route.runId),
    contextId: routeParamString(route.contextId),
    leaseId: routeParamString(route.leaseId),
    generation: routeParamString(route.generation),
    draft: routeParamString(route.draft),
    prefillCwd: routeParamString(route.prefillCwd),
    prefillRunner: routeParamString(route.prefillRunner),
    prefillModel: routeParamString(route.prefillModel),
  };
  if (
    !canOpenNativeConversation(
      access,
      params.runId || params.contextId || params.leaseId || params.generation,
    )
  )
    return <Redirect href={workspaceHome(access)} />;
  return (
    // A reconnect is not a new conversation: remounting would drop the keyboard and the scroll place.
    <NativeConversation
      key={JSON.stringify([profile, gatewayUrl, principalId, authorityEpoch, params])}
      params={params}
    />
  );
}

export default withViewState(NativeConversationRoute);
