import { readEvidenceReviewReport } from '@farmslot/adapter-sdk/evidence';
import {
  Methods,
  type Run,
  type RunDecision,
  type RunResolveDecisionResult,
  validVisualJudgmentReason,
} from '@farmslot/protocol';

import { readStoredArtifact } from '../../../artifact-response.js';
import { gateway } from '../../../gateway-client.js';
import { refreshRunMirror } from '../../shared/run-mirror-refresh.js';
import { runArtifactUrl } from '../../workspace/workspace-artifacts.js';
import type { WorkspaceEvidenceComparison } from '../../workspace/workspace-evidence-comparison.js';

import {
  captureEvidenceResolver,
  evidenceFileItem,
  openEvidenceLightbox,
} from './evidence-lightbox-controller.js';
import type { RunDetailHost } from './types.js';

export async function recordVisualReview(
  host: RunDetailHost,
  claimId: string,
  verdict: 'confirmed' | 'rejected',
): Promise<void> {
  const model = host.evidenceModel;
  const run = host.run;
  if (!model || !run || host._visualReviewBusy) return;
  const current = host._captureView(run.id);
  host._visualReviewBusy = true;
  host._visualReviewMessage = '';
  host._visualReviewFeedback = { claimId, phase: 'saving' };
  try {
    host._assertRunReady(run.id);
    host.recipeQuery.requireReady();
    host.progressQuery.requireReady();
    const request = model.visualReviewRequest(
      claimId,
      gateway.authenticatedPrincipal,
      verdict,
      validVisualJudgmentReason(
        model.visualReviewKind(claimId, gateway.authenticatedPrincipal) ?? undefined,
        verdict,
      )
        ? undefined
        : host._visualReviewReasons[claimId],
    );
    if (request.runId !== run.id) {
      throw new Error('The evidence selection changed. Refresh the run.');
    }
    await gateway.request(Methods.RUN_REVIEW_VISUAL_CLAIM, request, { timeout: null });
    if (!current()) return;
    host._visualReviewMessage = 'Visual judgment recorded.';
    host._visualReviewFeedback = undefined;
  } catch (error) {
    if (!current()) return;
    host._visualReviewMessage = error instanceof Error ? error.message : String(error);
    host._visualReviewFeedback = {
      claimId,
      phase: 'error',
      message: host._visualReviewMessage,
    };
  } finally {
    if (current()) host._visualReviewBusy = false;
  }
}

export function buildComparisonContext(
  host: RunDetailHost,
): WorkspaceEvidenceComparison | undefined {
  const model = host.evidenceModel;
  if (!model) return undefined;
  const resolve = captureEvidenceResolver(host);
  const open = (video: boolean, mediaPath?: string) => {
    const clip = model.playback.clip;
    const path = video && clip ? model.artifactPath(clip.videoPath) : mediaPath;
    if (!path || !model.selection) return;
    openEvidenceLightbox(host, {
      items: [
        {
          path,
          purpose: 'evidence',
          url: resolve(path),
          evidenceModel: model,
          fullscreen: video,
          ...(video && clip ? { initialTraceIndex: clip.traceIndex } : {}),
          caption: model.selection.caption,
          resolveArtifactUrl: resolve,
        },
      ],
      index: 0,
      scope: model.selection.caption,
      criterionId: model.selection.claimId ?? null,
    });
  };
  return {
    model,
    reviewer: gateway.authenticatedPrincipal,
    reviewing: host._visualReviewBusy,
    feedback: host._visualReviewFeedback,
    reviewScope: host._visualReviewScope,
    reviewReason: (id) => host._visualReviewReasons[id] ?? '',
    changeReviewReason: (id, reason) => {
      host._visualReviewReasons = { ...host._visualReviewReasons, [id]: reason };
    },
    recordReview:
      host.detailQuery.ready && host.recipeQuery.ready && host.progressQuery.ready
        ? (id, verdict) => recordVisualReview(host, id, verdict)
        : undefined,
    artifactUrl: resolve,
    changed: () => host.requestUpdate(),
    openMedia: (media, index) => {
      model.selectComparisonMedia(media.identity);
      if (index !== undefined) model.cueClip(index);
      open(index !== undefined, media.artifactPath);
    },
    openMoment: (id, index) => {
      model.selectClaim(id);
      model.cueClip(index);
      open(true);
    },
    openProofFile: (claimId, path) => {
      model.selectClaim(claimId, path);
      openEvidenceLightbox(host, {
        items: [evidenceFileItem(host, path, model)],
        index: 0,
        scope: `${claimId} evidence`,
        criterionId: claimId,
      });
    },
  };
}

export async function openOutputReport(host: RunDetailHost): Promise<void> {
  const run = host.run;
  const model = host.evidenceModel;
  if (!run || !model) return;
  const current = host._captureView(run.id);
  const resolveArtifactUrl = captureEvidenceResolver(host);
  try {
    const report = await readEvidenceReviewReport(model, async (path) => {
      const response = await readStoredArtifact(
        runArtifactUrl(
          run.id,
          model.report?.artifactManifest.find((file) => file.path === path) ?? { path },
        ),
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    });
    if (!current() || host.evidenceModel !== model) return;
    const manifestEntry = model.report?.artifactManifest.find((file) => file.path === report.path);
    openEvidenceLightbox(host, {
      items: [
        {
          path: report.path,
          purpose: 'report',
          url: runArtifactUrl(run.id, {
            path: report.path,
            bundleDigest: manifestEntry?.bundleDigest,
            sha256: manifestEntry?.sha256,
          }),
          verifiedText: report.body,
          caption: report.caption,
          evidenceModel: model,
          resolveArtifactUrl,
        },
      ],
      index: 0,
      scope: report.caption,
      criterionId: null,
    });
  } catch (error) {
    if (current()) {
      host._evidenceArtifactUnavailable = {
        path: model.report?.reportPath ?? 'report',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

export function openRecipeProof(host: RunDetailHost, traceIndex: number): void {
  const model = host.evidenceModel;
  const selected = model?.selectOccurrence(traceIndex);
  if (!model || !selected) return;
  const path = selected.clips[0]
    ? model.artifactPath(selected.clips[0].videoPath)
    : selected.artifacts[0]?.artifactPath;
  if (!selected.artifacts.length) {
    host._evidenceArtifactUnavailable = {
      path: selected.caption,
      reason: selected.message ?? 'This step has no proof artifact.',
    };
    return;
  }
  const resolveArtifactUrl = captureEvidenceResolver(host);
  const items = selected.artifacts.map((file) => ({
    path: file.artifactPath,
    purpose: 'evidence',
    url: resolveArtifactUrl(file.artifactPath),
    caption: selected.caption,
    evidenceModel: model,
    resolveArtifactUrl,
  }));
  openEvidenceLightbox(host, {
    items,
    index: Math.max(
      0,
      items.findIndex((item) => item.path === path),
    ),
    scope: selected.caption,
    criterionId: null,
  });
}

export async function closeOutput(
  host: RunDetailHost,
  run: Run,
  decision: RunDecision,
): Promise<void> {
  if (host._closingOutput || host._actionsBlocked()) return;
  const current = host._captureView(run.id);
  host._closingOutput = true;
  host._outputError = '';
  try {
    host._assertRunReady(run.id);
    await gateway.request<RunResolveDecisionResult>(
      Methods.RUN_RESOLVE_DECISION,
      { runId: run.id, decisionId: decision.id, actionId: 'close-run' },
      120_000,
    );
  } catch (error) {
    if (!current()) return;
    host._outputError = error instanceof Error ? error.message : String(error);
  } finally {
    if (current()) host._closingOutput = false;
  }
}

export async function refreshOutput(host: RunDetailHost, run: Run): Promise<void> {
  if (host._refreshingOutput) return;
  const current = host._captureView(run.id);
  host._refreshingOutput = true;
  host._outputError = '';
  try {
    host._assertRunReady(run.id);
    const result = await refreshRunMirror(run.id);
    if (!result.ok) throw new Error(result.reason || 'Could not retrieve worker output');
  } catch (error) {
    if (!current()) return;
    host._outputError = error instanceof Error ? error.message : String(error);
  } finally {
    if (current()) host._refreshingOutput = false;
  }
}
