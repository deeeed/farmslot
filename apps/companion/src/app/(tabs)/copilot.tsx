import { useLocalSearchParams, useRouter } from 'expo-router';

import { withViewState } from '../../components/view-state';
import { CopilotScreen } from '../../features/copilot/CopilotScreen';
import { useCopilotController } from '../../features/copilot/use-copilot-controller';
import { useCopilotHandoffDraft } from '../../features/copilot/use-copilot-handoff';
import { firstRouteParam } from '../../lib/tmux-workers';
import { decisionWorkspaceRouteParams } from '../../lib/workspace-navigation';

function CopilotRoute() {
  const router = useRouter();
  const { draft, handoffId } = useLocalSearchParams<{
    draft?: string | string[];
    handoffId?: string | string[];
  }>();
  const screen = useCopilotController();
  const pendingDraft = useCopilotHandoffDraft({
    handoffId: firstRouteParam(handoffId),
    legacyDraft: firstRouteParam(draft),
    nativeSession: screen.viewModel.runtime?.nativeSession,
  });
  return (
    <CopilotScreen
      {...screen}
      draft={pendingDraft}
      openNative={() => {
        screen.actions.prepareNativeHandoff(pendingDraft);
        router.push({ pathname: '/native' });
      }}
      openDecision={(decision) =>
        router.push({
          pathname: '/decision/[id]',
          params: {
            id: decision.id,
            ...decisionWorkspaceRouteParams(decision.decisionKind),
            ...(decision.runId ? { runId: decision.runId } : {}),
          },
        })
      }
      openRun={(run) => router.push({ pathname: '/run/[id]', params: { id: run.id } })}
    />
  );
}

export default withViewState(CopilotRoute);
