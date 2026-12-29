import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION,
  APPROVE_PUBLISH_UNRESOLVED_ACTION,
  evidenceAttestationAvailable,
  isPublishApprovalAction,
  isValidEvidenceAttestationReason,
  Methods,
  type Run,
  RUN_REFRESH_PUBLISH_PACKAGE_TIMEOUT_MS,
  type RunDecision,
  type RunGetResult,
} from '@farmslot/protocol';
import { canActOn, type ResourceQueryState } from '@farmslot/protocol/client-cache';
import {
  gateReviewLineageOptions,
  ReviewDispatchViewModel,
  reviewLineagesForRun,
  reviewRequestContextForRun,
} from '@farmslot/review-dispatch';

import type { MediaViewerItem } from '../../components/MediaViewer';
import { useConnectedTransport } from '../../hooks/useConnectedTransport';
import { useGateCriterionDrafts } from '../../hooks/useGateCriterionDrafts';
import { useHumanGateGuard } from '../../hooks/useHumanGateGuard';
import type { RunAcceptance } from '../../hooks/useRunAcceptance';
import { acceptanceEvidenceHref } from '../../lib/acceptance-evidence';
import {
  type ArtifactHttpHeaders,
  type ArtifactManifestEntry,
  groupVisualArtifactPairs,
  type VisualArtifactPair,
} from '../../lib/artifact-url';
import { requestClaimUntestableOverride } from '../../lib/claim-overrides';
import { currentFarmConnection } from '../../lib/connection-authority';
import { decisionResolveRequest, gateActionReasons } from '../../lib/decision-resolve';
import { onCurrentGate, requireCurrentGate } from '../../lib/decision-resolve-freshness';
import {
  evidenceMediaItems,
  recordedEvidenceArtifactUrl,
  selectedEvidenceMediaItem,
} from '../../lib/evidence-media-items';
import { showConfirm, toast } from '../../lib/feedback';
import {
  type ApprovePublishGuard,
  type GateReviewAction,
  type GateReviewSummary,
  gateReviewSummary,
  type GateReviewVerdict,
  HUMAN_GATE_DECISION_TYPE,
} from '../../lib/gate-review';
import { getResourceCache } from '../../lib/resource-cache';
import { readErrorMessage } from '../../lib/resource-read-status';
import { requestAnotherReviewRound } from '../../lib/review-budget';
import { assertNativeDecisionReady, assertNativeRunReady } from '../../lib/run-collections';
import { useConnectionStore } from '../../store/connection';
import { useDecisionStore } from '../../store/decisions';
import { heldConnectionCurrent } from '../../store/held-connection';
import { decisionDetailFromRun } from '../decision-workspace/components/decision-workspace-panels';
import { useRunDetailRun } from '../run-detail/use-run-detail-run';

import { useAdoptPublishedPr } from './use-adopt-published-pr';

export interface GateReviewRouteParams {
  runId: string;
  decisionId: string;
}

export interface GateReviewMedia {
  items: MediaViewerItem[];
  uri: string;
}

export interface GateReviewViewModel {
  run: Run;
  observation: ResourceQueryState<RunGetResult>;
  commandsReady: boolean;
  reviewPicker: ReviewDispatchViewModel;
  decision: RunDecision;
  summary: GateReviewSummary;
  reviews: GateReviewVerdict[];
  acceptance: RunAcceptance;
  gatewayUrl: string;
  artifacts: ArtifactManifestEntry[];
  pairs: VisualArtifactPair[];
  media: GateReviewMedia | null;
  guard: ApprovePublishGuard;
  actions: GateReviewAction[];
  authHeaders: ArtifactHttpHeaders;
  sendingActionId: string | null;
  attestationReason: string;
  draftActions: import('@farmslot/review-dispatch').CriterionDraftActions;
  /** A refresh that failed after the gate was already on screen. */
  error: string | null;
}

export type GateReviewScreenState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; viewModel: GateReviewViewModel };

export function useGateReviewController({ runId, decisionId }: GateReviewRouteParams) {
  const router = useRouter();
  const client = useConnectionStore((s) => s.client);
  const gatewayUrl = useConnectionStore((s) => s.gatewayUrl);
  const authHeaders = useConnectionStore((s) => s.activeProfileHttpAuthHeaders);
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);
  const connection = useConnectedTransport();
  const decisionsObservation = useDecisionStore((s) => s.observation);
  const { runQuery: query, runObservation: observation, run } = useRunDetailRun(runId);
  const actionsCurrent =
    // A live reread keeps the dock ready; each submit still checks freshness itself.
    canActOn(decisionsObservation, connection !== null) &&
    canActOn(observation, connection !== null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sendingActionId, setSendingActionId] = useState<string | null>(null);
  const [media, setMedia] = useState<GateReviewMedia | null>(null);
  useEffect(() => setMedia(null), [authorityEpoch, runId, decisionId]);
  const reviewPicker = useMemo(
    () =>
      new ReviewDispatchViewModel({
        context: { allowedActions: ['request-review'], allowSequence: true },
      }),
    [],
  );
  useEffect(() => {
    // ADR-063 Amendment 5: a gate lists its lineages; rows preselect their runner's latest
    // available one in WARM.
    const lineageOptions = gateReviewLineageOptions(run, decisionId);
    reviewPicker.setContext({
      ...reviewPicker.context,
      reviewLineages: reviewLineagesForRun(run),
      reviewContext: lineageOptions ? undefined : reviewRequestContextForRun(run),
      lineageOptions,
    });
  }, [decisionId, reviewPicker, run]);

  // The shared cache owns full detail, reconnect reads and notification catch-up.
  useEffect(() => {
    setLoadError(null);
    setSendingActionId(null);
  }, [authorityEpoch, gatewayUrl, runId, decisionId]);
  const retry = useCallback(async () => {
    if (query) await getResourceCache()?.retry(query);
  }, [query]);

  const decision = run?.decisions.find((candidate) => candidate.id === decisionId) ?? null;
  const gate = useHumanGateGuard(client, run, decision);
  // Send re-checks the gate as it is when the operator confirms, not as it was
  // when the confirmation opened.
  const draftState = useGateCriterionDrafts({
    runId,
    decision,
    acceptance: gate?.acceptance,
    client,
  });
  const {
    model: criterionDrafts,
    actions: draftActions,
    reasonInput,
    attestationReason,
  } = draftState;
  const latestRef = useRef({ run, decision, gate, attestationReason, reasonInput });
  latestRef.current = { run, decision, gate, attestationReason, reasonInput };

  const viewModel = useMemo((): Omit<GateReviewViewModel, 'sendingActionId' | 'error'> | null => {
    if (!run || !decision || !gate) return null;
    const { acceptance } = gate;
    const artifacts =
      decision.payload?.kind === 'ready'
        ? (decision.payload.prPackage?.evidenceManifest ?? decision.payload.artifactManifest ?? [])
        : [];
    return {
      run,
      observation,
      commandsReady: actionsCurrent,
      reviewPicker,
      decision,
      summary: gateReviewSummary(decision),
      reviews: gate.reviews,
      acceptance,
      gatewayUrl,
      artifacts,
      pairs: groupVisualArtifactPairs(
        artifacts,
        (artifact) =>
          recordedEvidenceArtifactUrl(gatewayUrl, run.id, acceptance.evidenceModel, artifact),
        acceptance.evidenceModel,
      ).pairs,
      media,
      guard: gate.guard,
      actions: gate.actions.map((action) =>
        actionsCurrent
          ? action
          : {
              ...action,
              disabledReason: 'Wait for current decisions before acting.',
            },
      ),
      attestationReason: reasonInput,
      draftActions,
      authHeaders,
    };
  }, [
    actionsCurrent,
    draftActions,
    reasonInput,
    attestationReason,
    authHeaders,
    decision,
    gate,
    gatewayUrl,
    media,
    observation,
    reviewPicker,
    run,
  ]);

  const openEvidence = useCallback(
    (criterionId: string, path: string) => {
      router.push(
        acceptanceEvidenceHref(
          runId,
          criterionId,
          path,
          gate?.acceptance.recipeRunId,
          decision?.id,
        ),
      );
    },
    [decision?.id, gate?.acceptance.recipeRunId, router, runId],
  );

  const openLog = useCallback(
    (artifact: string) => {
      router.push({
        pathname: '/workspace/run/[runId]/files',
        params: { runId, artifact, recipeRun: 'decision-evidence', evidenceDecision: decision?.id },
      });
    },
    [decision?.id, router, runId],
  );

  const resolve = useCallback(
    (action: GateReviewAction, selectionData?: Record<string, unknown>) => {
      if (!client || !run || !decision || decision.resolvedAt) return;
      try {
        assertNativeDecisionReady(decision.id);
        assertNativeRunReady(run.id, run);
      } catch (error) {
        warnNotCurrent(error);
        return;
      }
      if (action.disabledReason) {
        // The button is disabled; this only guards a stale press racing a re-render.
        toast.warn(action.label, action.disabledReason);
        return;
      }
      if (
        (action.id === APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION ||
          action.id === APPROVE_PUBLISH_UNRESOLVED_ACTION) &&
        !isValidEvidenceAttestationReason(attestationReason)
      ) {
        toast.warn(action.label, 'A written reason is required.');
        return;
      }
      // Bound to the package on screen now, the one the operator is confirming.
      const confirmedReasons = gateActionReasons(
        action.id,
        attestationReason,
        evidenceAttestationAvailable(
          decision.payload?.kind === 'ready' ? decision.payload.gateReadiness : undefined,
          action.id,
        ),
      );
      const confirmed = decisionResolveRequest(
        decisionDetailFromRun(run, decision),
        action.id,
        null,
        selectionData,
        confirmedReasons.evidenceAttestationReason,
        confirmedReasons.reason,
      );
      showConfirm('Confirm action', `${action.label} for ${decision.title}?`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Send',
          onPress: onCurrentGate(run.id, () => {
            try {
              assertNativeDecisionReady(decision.id);
              assertNativeRunReady(run.id, run);
            } catch (error) {
              warnNotCurrent(error);
              return;
            }
            const latest = latestRef.current;
            const current = latest.gate?.actions.find((candidate) => candidate.id === action.id);
            if (!latest.run || !latest.decision || latest.decision.resolvedAt || !current) {
              toast.warn(action.label, 'The gate changed; review it again before sending.');
              return;
            }
            if (current.disabledReason) {
              toast.warn(action.label, current.disabledReason);
              return;
            }
            if (
              (action.id === APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION ||
                action.id === APPROVE_PUBLISH_UNRESOLVED_ACTION) &&
              !isValidEvidenceAttestationReason(latest.attestationReason)
            ) {
              toast.warn(action.label, 'A written reason is required.');
              return;
            }
            // A package refreshed while the confirmation was open was not reviewed.
            const latestReasons = gateActionReasons(
              action.id,
              latest.attestationReason,
              evidenceAttestationAvailable(
                latest.decision.payload?.kind === 'ready'
                  ? latest.decision.payload.gateReadiness
                  : undefined,
                action.id,
              ),
            );
            const now = decisionResolveRequest(
              decisionDetailFromRun(latest.run, latest.decision),
              action.id,
              null,
              selectionData,
              latestReasons.evidenceAttestationReason,
              latestReasons.reason,
            );
            if (JSON.stringify(now) !== JSON.stringify(confirmed)) {
              toast.warn(action.label, 'The publish package changed; review it again.');
              return;
            }
            setSendingActionId(action.id);
            const currentConnection = currentFarmConnection(client, useConnectionStore.getState);
            const scope = criterionDrafts.scopeVersion;
            // Writes stay direct; the cached run and decisions observe their notifications.
            // A run-bound publish gate confirms only run.resolveDecision; skips go through drafts.
            const resolveConfirmed = async () => {
              if (confirmed.method !== Methods.RUN_RESOLVE_DECISION)
                throw new Error(`Gate review does not send ${confirmed.method}`);
              return client.request(Methods.RUN_RESOLVE_DECISION, confirmed.params, null);
            };
            const submit = () =>
              isPublishApprovalAction(action.id) && criterionDrafts.entries.length
                ? draftState.submit({
                    run: latest.run!,
                    decision: latest.decision!,
                    actionId: action.id,
                    reason: latest.reasonInput,
                    selectionData,
                    applied: () => {},
                  })
                : resolveConfirmed();
            void submit()
              .then(() => {
                if (scope === criterionDrafts.scopeVersion && currentConnection())
                  return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
              })
              .catch((err: Error) => {
                if (currentConnection()) draftState.reportError(scope, 'Failed to resolve')(err);
              })
              .finally(() => {
                if (scope === criterionDrafts.scopeVersion) setSendingActionId(null);
              });
          }),
        },
      ]);
    },
    [attestationReason, draftState, criterionDrafts, client, decision, run],
  );

  const adoptPublishedPr = useAdoptPublishedPr({ client, run, decision, setSendingActionId });
  const state = gateReviewScreenState({
    run,
    decision,
    viewModel,
    loadError: loadError ?? readErrorMessage(observation, heldConnectionCurrent()) ?? null,
    sendingActionId: sendingActionId ?? criterionDrafts.submissionActionId,
  });

  return {
    state,
    actions: {
      closeMedia: () => setMedia(null),
      openVisual: (uri: string) => {
        if (!viewModel) return;
        viewModel.acceptance.evidenceModel?.clearSelection();
        setMedia({
          uri,
          items: evidenceMediaItems(
            viewModel.artifacts,
            (artifact) =>
              recordedEvidenceArtifactUrl(
                gatewayUrl,
                runId,
                viewModel.acceptance.evidenceModel,
                artifact,
              ),
            authHeaders,
            viewModel.acceptance.evidenceModel,
            { runId, decisionId: decision?.id },
          ),
        });
      },
      openRecordedEvidence: (model: EvidenceReviewModel, path: string) => {
        const item = selectedEvidenceMediaItem(
          model,
          path,
          (artifactPath) => recordedEvidenceArtifactUrl(gatewayUrl, runId, model, artifactPath),
          authHeaders,
          { runId, decisionId: decision?.id },
        );
        setMedia({ items: [item], uri: item.uri });
      },
      recordVisualReview: async (
        claimId: string,
        verdict: 'confirmed' | 'rejected',
        reason?: string,
      ) => {
        if (!gate) throw new Error('The gate evidence review is unavailable.');
        assertNativeRunReady(runId, run ?? undefined);
        await gate.acceptance.recordVisualReview(claimId, verdict, reason);
      },
      markUntestable: async (claimId: string, reason: string) => {
        const model = viewModel?.acceptance.evidenceModel;
        if (!client || !run || !decision || !model) return;
        try {
          await requireCurrentGate(run, decision.id);
          await requestClaimUntestableOverride(client, run.id, decision, model, claimId, reason);
        } catch (error) {
          setLoadError(error instanceof Error ? error.message : String(error));
        }
      },
      giveAnotherRound: async (brief: string) => {
        if (!client || !run || !decision) return;
        try {
          await requireCurrentGate(run, decision.id);
          await requestAnotherReviewRound(client, run.id, decision, brief);
        } catch (error) {
          setLoadError(error instanceof Error ? error.message : String(error));
        }
      },
      refreshPackage: async () => {
        if (
          sendingActionId ||
          !client ||
          !run ||
          decision?.payload?.kind !== 'ready' ||
          !decision.payload.prPackage
        )
          return;
        setSendingActionId('refresh-package');
        try {
          await requireCurrentGate(run, decision.id);
          // The gateway may first wait for a worker still finishing its turn.
          await client.request(
            Methods.RUN_REFRESH_PUBLISH_PACKAGE,
            { runId: run.id, decisionId: decision.id },
            RUN_REFRESH_PUBLISH_PACKAGE_TIMEOUT_MS,
          );
        } catch (error) {
          setLoadError(error instanceof Error ? error.message : String(error));
        } finally {
          setSendingActionId(null);
        }
      },
      adoptPublishedPr,
      refresh: () => void retry(),
      openEvidence,
      openLog,
      resolve: onCurrentGate(runId, resolve),
      setAttestationReason: draftState.setReason,
    },
  };
}

function warnNotCurrent(error: unknown) {
  toast.error('Decision is not current', error instanceof Error ? error.message : String(error));
}

export type GateReviewActions = ReturnType<typeof useGateReviewController>['actions'];

function gateReviewScreenState(input: {
  run: Run | null;
  decision: RunDecision | null;
  viewModel: Omit<GateReviewViewModel, 'sendingActionId' | 'error'> | null;
  loadError: string | null;
  sendingActionId: string | null;
}): GateReviewScreenState {
  const { run, decision, viewModel, loadError, sendingActionId } = input;
  if (!run) return loadError ? { status: 'error', message: loadError } : { status: 'loading' };
  if (!decision) return { status: 'error', message: 'This gate is no longer on the run.' };
  if (decision.type !== HUMAN_GATE_DECISION_TYPE || !viewModel) {
    return { status: 'error', message: 'This decision is not a publish gate.' };
  }
  return { status: 'ready', viewModel: { ...viewModel, sendingActionId, error: loadError } };
}
