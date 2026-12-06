import { Redirect, useLocalSearchParams, useRouter } from 'expo-router';

import { withViewState } from '../../components/view-state';
import { CopilotScreen } from '../../features/copilot/CopilotScreen';
import { useCopilotController } from '../../features/copilot/use-copilot-controller';
import { useCopilotHandoffDraft } from '../../features/copilot/use-copilot-handoff';
import { firstRouteParam } from '../../lib/tmux-workers';
import { decisionWorkspaceRouteParams } from '../../lib/workspace-navigation';
import { useFeatureFlagsStore } from '../../store/feature-flags';

function CopilotRouteContent() {
  const router = useRouter();
  const { draft, handoffId } = useLocalSearchParams<{
    draft?: string | string[];
    handoffId?: string | string[];
  }>();
  const legacyDraft = firstRouteParam(draft)?.trim();
  const screen = useCopilotController();
  useCopilotHandoffDraft({
    handoffId: firstRouteParam(handoffId),
    legacyDraft,
    applyDraftRequest: screen.actions.applyDraftRequest,
  });
  return (
    <CopilotScreen
      {...screen}
      openNative={() => {
        screen.actions.prepareNativeHandoff(legacyDraft, { preserveExisting: true });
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

function CopilotRoute() {
  const copilotEnabled = useFeatureFlagsStore((s) => s.flags.copilot);
  if (!copilotEnabled) {
    return <Redirect href="/(tabs)/runs" />;
  }
  return <CopilotRouteContent />;
}

export default withViewState(CopilotRoute);
