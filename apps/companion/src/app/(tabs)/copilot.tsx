import { useLocalSearchParams, useRouter } from 'expo-router';

import { withViewState } from '../../components/view-state';
import { CopilotScreen } from '../../features/copilot/CopilotScreen';
import { useCopilotController } from '../../features/copilot/use-copilot-controller';
import { firstRouteParam } from '../../lib/tmux-workers';
import { decisionWorkspaceRouteParams } from '../../lib/workspace-navigation';

function CopilotRoute() {
  const router = useRouter();
  const { draft } = useLocalSearchParams<{ draft?: string | string[] }>();
  const pendingDraft = firstRouteParam(draft)?.trim();
  const screen = useCopilotController();
  const activeDraft = screen.viewModel.draftRequest?.text || pendingDraft;
  return (
    <CopilotScreen
      {...screen}
      draft={pendingDraft}
      openNative={() =>
        router.push({ pathname: '/native', params: activeDraft ? { draft: activeDraft } : {} })
      }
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
