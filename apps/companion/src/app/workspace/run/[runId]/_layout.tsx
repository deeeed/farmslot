import { useLocalSearchParams } from 'expo-router';

import { routeParamString } from '../../../../features/workspace-shared/route-params';
import { WorkspaceTabsLayout } from '../../../../features/workspace-shared/WorkspaceTabsLayout';
import { selectReviewWorkspaceDecision } from '../../../../lib/workspace-decisions';
import { useRunStore } from '../../../../store/runs';

export default function RunWorkspaceTabsLayout() {
  const {
    runId,
    recipeRun,
    artifact,
    workspace,
    decisionKind,
    decisionId,
    evidenceDecision,
    bundleDigest,
  } = useLocalSearchParams<{
    runId: string | string[];
    recipeRun?: string | string[];
    artifact?: string | string[];
    workspace?: string | string[];
    decisionKind?: string | string[];
    decisionId?: string | string[];
    evidenceDecision?: string | string[];
    bundleDigest?: string | string[];
  }>();
  const resolvedRunId = routeParamString(runId);
  const run = useRunStore((state) =>
    state.runs.find((candidate) => candidate.id === resolvedRunId),
  );
  const explicitDecisionId = routeParamString(evidenceDecision) || routeParamString(decisionId);
  const gateDecisionId = explicitDecisionId || selectReviewWorkspaceDecision(run)?.id || '';
  const explicitBundleDigest = routeParamString(bundleDigest);
  // Only carry explicit decision/bundle pins into Evidence/Diff/Timeline/Files tabs.
  // An inferred active gate belongs exclusively to the Gate tab so ordinary unpinned
  // run views never inherit an implicit decision pin.
  const sharedParams = {
    runId: resolvedRunId,
    ...(routeParamString(recipeRun) ? { recipeRun: routeParamString(recipeRun) } : {}),
    ...(routeParamString(artifact) ? { artifact: routeParamString(artifact) } : {}),
    ...(routeParamString(workspace) ? { workspace: routeParamString(workspace) } : {}),
    ...(routeParamString(decisionKind) ? { decisionKind: routeParamString(decisionKind) } : {}),
    ...(explicitDecisionId
      ? { decisionId: explicitDecisionId, evidenceDecision: explicitDecisionId }
      : {}),
    ...(explicitBundleDigest ? { bundleDigest: explicitBundleDigest } : {}),
  };
  const gateParams = {
    ...sharedParams,
    ...(gateDecisionId ? { decisionId: gateDecisionId } : {}),
  };

  const tabs = [
    {
      href: { pathname: '/workspace/run/[runId]/evidence' as const, params: sharedParams },
      label: 'Evidence',
      name: 'evidence',
      testID: 'companion-run-tab-evidence',
    },
    {
      href: { pathname: '/workspace/run/[runId]/diff' as const, params: sharedParams },
      label: 'Diff',
      name: 'diff',
      testID: 'companion-run-tab-diff',
    },
    {
      href: { pathname: '/workspace/run/[runId]/timeline' as const, params: sharedParams },
      label: 'Timeline',
      name: 'timeline',
      testID: 'companion-run-tab-timeline',
    },
    {
      href: { pathname: '/workspace/run/[runId]/files' as const, params: sharedParams },
      label: 'Files',
      name: 'files',
      testID: 'companion-run-tab-files',
    },
    ...(gateDecisionId
      ? [
          {
            href: { pathname: '/workspace/run/[runId]/gate' as const, params: gateParams },
            label: 'Gate',
            name: 'gate',
            testID: 'companion-run-tab-gate',
          },
        ]
      : []),
  ];

  return <WorkspaceTabsLayout fallbackHref="/(tabs)/runs" title="Run Detail" tabs={tabs} />;
}
