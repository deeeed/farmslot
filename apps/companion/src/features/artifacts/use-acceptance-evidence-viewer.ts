import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';

import type { Run } from '@farmslot/protocol';
import type { SharedRunArtifactOwner } from '@farmslot/protocol/surfaces/view-links';
import { acceptanceClaimRows } from '@farmslot/review-dispatch';

import type { EvidenceAcceptanceReview } from '../../components/EvidenceAcOverlay';
import type { MediaViewerItem } from '../../components/MediaViewer';
import { useRunAcceptance } from '../../hooks/useRunAcceptance';
import { acceptanceEvidenceViewer } from '../../lib/acceptance-evidence';
import {
  type ArtifactHttpHeaders,
  artifactUrl,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
} from '../../lib/artifact-url';
import { recordedEvidenceArtifactUrl } from '../../lib/evidence-media-items';
import type { GatewayClient } from '../../lib/gateway-client';

export interface AcceptanceEvidenceViewerInput {
  client: GatewayClient | null;
  run: Run | null;
  /** Route `ac`; empty when the screen was not opened on a criterion. */
  criterionId: string;
  /** Route `evidence`: the task-relative file to open on. */
  evidencePath: string;
  recipeRunId?: string;
  decisionId?: string;
  bundleDigest?: string;
  sharedOwner: SharedRunArtifactOwner;
  disabled?: boolean;
  gatewayUrl: string;
  authHeaders: ArtifactHttpHeaders;
}

/**
 * The run files screen opened on one acceptance criterion's evidence (`ac` +
 * `evidence` route params): the viewer swipes through that criterion's files only
 * and its header carries the criterion's verdict. Closing returns to the screen
 * that opened it.
 */
export function useAcceptanceEvidenceViewer(input: AcceptanceEvidenceViewerInput) {
  const { client, run, criterionId, evidencePath, gatewayUrl, authHeaders } = input;
  const router = useRouter();
  const active = Boolean(!input.disabled && criterionId && evidencePath);
  const acceptance = useRunAcceptance(client, active ? run : null, {
    recipeRunId: input.recipeRunId,
    decisionId: input.decisionId,
    bundleDigest: input.bundleDigest,
  });
  const [open, setOpen] = useState(active);

  useEffect(() => {
    setOpen(active);
  }, [active, criterionId, evidencePath]);

  const row = acceptance.view?.rows.find((candidate) => candidate.criterion.id === criterionId);
  const runId = run?.id ?? '';
  const decisionId = run?.decisions.find(
    (decision) => decision.id === input.decisionId && decision.payload?.kind === 'ready',
  )?.id;
  const resolveArtifactUrl = useCallback(
    (path: string) => {
      if (input.bundleDigest) {
        const isTaskRelative = acceptance.evidenceModel?.report?.artifactManifest.some(
          (entry) => entry.path === path,
        );
        return artifactUrl(
          gatewayUrl,
          runId,
          path,
          isTaskRelative
            ? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM
            : (acceptance.recipeRunId ?? input.recipeRunId ?? undefined),
          undefined,
          input.bundleDigest,
        );
      }
      return acceptance.evidenceModel?.report
        ? recordedEvidenceArtifactUrl(gatewayUrl, runId, acceptance.evidenceModel, path)
        : artifactUrl(gatewayUrl, runId, path, acceptance.recipeRunId ?? undefined);
    },
    [
      acceptance.evidenceModel,
      acceptance.recipeRunId,
      gatewayUrl,
      input.bundleDigest,
      input.recipeRunId,
      runId,
    ],
  );
  const viewer = useMemo(
    () =>
      row && runId
        ? acceptanceEvidenceViewer(
            row,
            evidencePath,
            resolveArtifactUrl,
            acceptance.evidenceModel ?? undefined,
          )
        : null,
    [acceptance.evidenceModel, evidencePath, resolveArtifactUrl, row, runId],
  );
  // The run's criteria over the recording, the rows its acceptance list shows.
  const review = useMemo<EvidenceAcceptanceReview | undefined>(() => {
    const { view, evidenceModel } = acceptance;
    if (!view || !evidenceModel) return undefined;
    return {
      rows: acceptanceClaimRows({
        criteria: acceptance.acceptanceCriteria ?? undefined,
        ledger: acceptance.acceptanceStatus ?? undefined,
        claims: view.rows.map(({ review: reviewed, criterion }) => reviewed ?? criterion),
        judgmentRows: evidenceModel.judgmentRows(acceptance.reviewer),
        pendingVisualClaimIds: evidenceModel.pendingVisualClaimIds,
      }),
      record: acceptance.commandsReady ? acceptance.recordVisualReview : undefined,
      evidenceKey: acceptance.evidenceKey,
    };
  }, [acceptance]);
  const items = useMemo<MediaViewerItem[]>(
    () =>
      (viewer?.items ?? []).map((item) => ({
        uri: item.uri,
        title: item.title,
        detail: item.detail,
        mediaType: item.mediaType,
        authHeaders,
        path: item.path,
        bundleDigest: input.bundleDigest,
        evidenceModel: acceptance.evidenceModel ?? undefined,
        evidenceKey: acceptance.evidenceKey,
        resolveArtifactUrl,
        sharedArtifact: {
          path: item.path,
          recipeRunId: acceptance.recipeRunId ?? undefined,
          decisionId,
          criterionId,
          ...input.sharedOwner,
        },
      })),
    [
      acceptance.evidenceKey,
      acceptance.evidenceModel,
      acceptance.recipeRunId,
      authHeaders,
      input.bundleDigest,
      criterionId,
      decisionId,
      input.sharedOwner,
      resolveArtifactUrl,
      viewer,
    ],
  );

  const error = !active
    ? null
    : (acceptance.error ??
      (acceptance.view && !row
        ? `${criterionId} is not a criterion of this run`
        : row && !viewer
          ? `${evidencePath} is not evidence for ${criterionId}`
          : null));

  const dismiss = useCallback(() => {
    setOpen(false);
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    if (router.canGoBack()) router.back();
  }, [router]);

  return {
    visible: open && items.length > 0,
    items,
    review,
    initialIndex: viewer?.initialIndex ?? 0,
    error,
    dismiss,
    close,
  };
}
