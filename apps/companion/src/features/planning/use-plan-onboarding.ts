import { useCallback } from 'react';

import {
  buildPlanDraftPrompt,
  isPlanGuideOpen,
  PLAN_DESCRIPTION_MAX_LENGTH,
  PLAN_GUIDE_FIELD,
} from '@farmslot/protocol';

import { useViewChoice } from '../../components/view-state';
import { companionCopilotWorkspaceKey, copilotHandoffRoute } from '../../lib/copilot-handoff';
import { useConnectionStore } from '../../store/connection';

/** Guide visibility (kept in the Plan link) and the unsent "Draft with Co-Pilot" hand-off. */
export function usePlanOnboarding(params: {
  router: { push: (route: ReturnType<typeof copilotHandoffRoute>) => void };
  activePlans: number;
  plansLoaded: boolean;
  selectedProjects: readonly string[];
}) {
  const { router, activePlans, plansLoaded, selectedProjects } = params;
  const [choice, setChoice] = useViewChoice(PLAN_GUIDE_FIELD);
  const guideOpen = isPlanGuideOpen({ choice, activePlans, plansLoaded });
  const toggleGuide = useCallback(
    () => setChoice(guideOpen ? 'closed' : 'open'),
    [guideOpen, setChoice],
  );
  const project = selectedProjects.length === 1 ? selectedProjects[0] : undefined;
  const draftPlan = useCallback(() => {
    router.push(
      copilotHandoffRoute(
        buildPlanDraftPrompt({ project }),
        companionCopilotWorkspaceKey(useConnectionStore.getState()),
        // The request is longer than the default hand-off cap; a cut one loses its last line.
        PLAN_DESCRIPTION_MAX_LENGTH * 2,
      ),
    );
  }, [project, router]);
  return { guideOpen, toggleGuide, draftPlan };
}
