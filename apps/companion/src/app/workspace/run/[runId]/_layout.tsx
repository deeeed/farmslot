import { useLocalSearchParams } from 'expo-router';

import { resolveRunEvidencePin } from '../../../../features/run-detail/run-evidence';
import { useRunDetailRun } from '../../../../features/run-detail/use-run-detail-run';
import { routeParamString } from '../../../../features/workspace-shared/route-params';
import { WorkspaceTabsLayout } from '../../../../features/workspace-shared/WorkspaceTabsLayout';
import { selectReviewWorkspaceDecision } from '../../../../lib/workspace-decisions';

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
  const { run, row } = useRunDetailRun(resolvedRunId);
  // Keep explicit snapshot pins (`evidenceDecision` / `bundleDigest`) strictly separate from the
  // Gate tab's `decisionId` so switching tabs from a normal Gate (such as a No-change gate) never
  // promotes it into an evidence pin, and bundle-only pins never mount an unrelated Gate tab.
  const explicitEvidenceDecision = routeParamString(evidenceDecision).trim();
  const explicitGateDecision = routeParamString(decisionId).trim();
  const explicitBundleDigest = routeParamString(bundleDigest).trim();
  const hasExplicitPin = Boolean(explicitEvidenceDecision || explicitBundleDigest);
  const resolvedPin =
    hasExplicitPin && run
      ? resolveRunEvidencePin(run, explicitEvidenceDecision || null, explicitBundleDigest || null)
      : undefined;
  // Validate explicit snapshot pins against the loaded full run before promoting them to the Gate tab:
  // an unavailable/mismatched, still-loading, or bundle-only pin must never mount an actionable or unrelated gate.
  const gateDecisionId = hasExplicitPin
    ? resolvedPin?.status === 'decision'
      ? resolvedPin.decision.id
      : ''
    : explicitGateDecision || selectReviewWorkspaceDecision(run ?? row)?.id || '';
  const sharedParams = {
    runId: resolvedRunId,
    ...(routeParamString(recipeRun) ? { recipeRun: routeParamString(recipeRun) } : {}),
    ...(routeParamString(artifact) ? { artifact: routeParamString(artifact) } : {}),
    ...(routeParamString(workspace) ? { workspace: routeParamString(workspace) } : {}),
    ...(routeParamString(decisionKind) ? { decisionKind: routeParamString(decisionKind) } : {}),
    ...(explicitEvidenceDecision ? { evidenceDecision: explicitEvidenceDecision } : {}),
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
