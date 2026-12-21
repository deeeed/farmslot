import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import { type Run } from '@farmslot/protocol';

import { type MediaViewerItem } from '../../components/MediaViewer';
import { useRunOutputReport } from '../../hooks/useRunOutputReport';
import { closeArtifactDocument, readStoredArtifact } from '../../lib/artifact-response';
import { type ArtifactManifestEntry, type VisualArtifactPair } from '../../lib/artifact-url';
import {
  type DecisionDocumentContent,
  decisionDocumentSelection,
  decisionEvidenceMediaItems,
} from '../../lib/decision-evidence-media';
import { type DecisionPresentation, documentTitle } from '../../lib/decision-presentation';
import {
  evidenceViewerSelection,
  recordedEvidenceArtifactUrl,
  selectedEvidenceMediaItem,
} from '../../lib/evidence-media-items';
import { toast } from '../../lib/feedback';
import { useEvidenceAnnotator } from '../visual-review/use-evidence-annotator';

import { type DecisionDetail } from './decision-workspace-model';

export interface UseDecisionMediaViewersInput {
  scopeKey: string;
  captureCurrent: () => () => boolean;
  sourceRun: Run | null;
  decision: DecisionDetail | null;
  presentation: DecisionPresentation | null;
  gatewayUrl: string;
  artifactAuthHeaders: Record<string, string>;
  checkedEvidenceModel: EvidenceReviewModel | null | undefined;
  outputEvidenceModel: EvidenceReviewModel | null | undefined;
  recipeFallbackPairs: VisualArtifactPair[];
  actionsCurrent: boolean;
}

export function useDecisionMediaViewers({
  scopeKey,
  captureCurrent,
  sourceRun,
  decision,
  presentation,
  gatewayUrl,
  artifactAuthHeaders,
  checkedEvidenceModel,
  outputEvidenceModel,
  recipeFallbackPairs,
  actionsCurrent,
}: UseDecisionMediaViewersInput) {
  const [viewerUri, setViewerUri] = useState<string | null>(null);
  const [comparisonViewerItems, setComparisonViewerItems] = useState<MediaViewerItem[] | null>(
    null,
  );
  const [documentViewer, setDocumentViewer] = useState<DecisionDocumentContent | null>(null);
  const [loadingDocument, setLoadingDocument] = useState<string | null>(null);
  const documentAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    documentAbortRef.current?.abort();
    setViewerUri(null);
    setComparisonViewerItems(null);
    setDocumentViewer(null);
    setLoadingDocument(null);
  }, [scopeKey]);

  useEffect(() => {
    return () => {
      documentAbortRef.current?.abort();
    };
  }, []);

  const openDocumentArtifact = useCallback(
    (artifact: ArtifactManifestEntry) => {
      if (!presentation?.runId) return;
      const sharedArtifact = decisionDocumentSelection(
        presentation.runId,
        sourceRun?.slotId ?? undefined,
        artifact,
      );
      const url = recordedEvidenceArtifactUrl(
        gatewayUrl,
        presentation.runId,
        checkedEvidenceModel,
        artifact,
      );
      documentAbortRef.current?.abort();
      const controller = new AbortController();
      documentAbortRef.current = controller;
      setLoadingDocument(artifact.path);
      const current = captureCurrent();
      const applyStored = (response: Response) =>
        Promise.resolve(response)
          .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.text();
          })
          .then((body) => {
            if (current()) {
              setDocumentViewer({ title: documentTitle(artifact.path), body, sharedArtifact });
              setLoadingDocument(null);
            }
          });
      readStoredArtifact(url, artifactAuthHeaders, {
        signal: controller.signal,
        onStored: applyStored,
      })
        .then(applyStored)
        .catch((err: Error) => {
          // Abort is the expected cleanup path when the operator closes/navigates mid-fetch.
          if (err.name === 'AbortError' || !current()) return;
          toast.error('Failed to load document', err.message);
        })
        .finally(() => {
          if (!controller.signal.aborted && current()) setLoadingDocument(null);
        });
    },
    [
      artifactAuthHeaders,
      captureCurrent,
      checkedEvidenceModel,
      gatewayUrl,
      presentation?.runId,
      sourceRun?.slotId,
    ],
  );

  const outputReport = useRunOutputReport({
    evidenceModel: outputEvidenceModel,
    runId: presentation?.runId,
    gatewayUrl,
    authHeaders: artifactAuthHeaders,
    contextKey: scopeKey,
  });

  const annotator = useEvidenceAnnotator({ run: sourceRun, commandsReady: actionsCurrent });

  const closeViewer = useCallback(() => {
    setViewerUri(null);
    setComparisonViewerItems(null);
  }, []);

  const closeDocumentViewer = useCallback(
    () => closeArtifactDocument(documentAbortRef, () => setDocumentViewer(null)),
    [],
  );

  const openReportSection = useCallback((section: DecisionDocumentContent) => {
    setDocumentViewer(section);
  }, []);

  const openVisualArtifact = useCallback(
    (uri: string) => {
      checkedEvidenceModel?.clearSelection();
      setComparisonViewerItems(null);
      setViewerUri(uri);
    },
    [checkedEvidenceModel],
  );

  const openRecordedEvidence = useCallback(
    (model: EvidenceReviewModel, path: string) => {
      if (!presentation?.runId || !decision) return;
      const runId = presentation.runId;
      const item = selectedEvidenceMediaItem(
        model,
        path,
        (targetPath) => recordedEvidenceArtifactUrl(gatewayUrl, runId, model, targetPath),
        artifactAuthHeaders,
        {
          runId,
          slotId: sourceRun?.slotId ?? undefined,
          decisionId: decision.payload?.kind === 'ready' ? decision.id : undefined,
        },
      );
      setComparisonViewerItems([item]);
      setViewerUri(item.uri);
    },
    [artifactAuthHeaders, decision, gatewayUrl, presentation?.runId, sourceRun?.slotId],
  );

  const visualViewerItems = useMemo(
    () =>
      decisionEvidenceMediaItems({
        runId: presentation?.runId,
        slotId: sourceRun?.slotId ?? undefined,
        artifacts: presentation?.artifactManifest ?? [],
        gatewayUrl,
        authHeaders: artifactAuthHeaders,
        recordedModel: checkedEvidenceModel,
        evidenceModel: checkedEvidenceModel,
        recipeFallbackPairs,
      }),
    [
      artifactAuthHeaders,
      checkedEvidenceModel,
      gatewayUrl,
      presentation?.artifactManifest,
      presentation?.runId,
      recipeFallbackPairs,
      sourceRun?.slotId,
    ],
  );

  const { items: viewerItems, index: viewerIndex } = useMemo(
    () => evidenceViewerSelection(viewerUri, visualViewerItems, comparisonViewerItems),
    [comparisonViewerItems, viewerUri, visualViewerItems],
  );
  const canShowViewer = viewerUri != null && viewerIndex >= 0;

  return {
    viewerUri,
    viewerItems,
    viewerIndex,
    canShowViewer,
    documentViewer,
    loadingDocument,
    outputReport,
    annotator,
    openDocumentArtifact,
    openVisualArtifact,
    openRecordedEvidence,
    openReportSection,
    closeViewer,
    closeDocumentViewer,
  };
}
