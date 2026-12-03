import type { VisualReviewAnnotation, VisualReviewFeedbackDraft } from '@farmslot/protocol';

import {
  formatUniversalVisualFeedback,
  formatUniversalVisualFeedbackForWorker,
  hasUniversalVisualFeedback,
  UNIVERSAL_CAPTURE_ID,
  UNIVERSAL_SURFACE_ID,
  type UniversalImageTarget,
} from '../../lib/universal-visual-feedback';
import {
  addVisualReviewAnnotation,
  emptyVisualReviewDraft,
  moveVisualReviewAnnotation,
  removeVisualReviewAnnotation,
  setVisualReviewSurfaceNote,
  updateVisualReviewAnnotation,
  type VisualReviewAnnotationInput,
} from '../../lib/visual-review';

import type { VisualReviewAnnotationMode } from './visual-review-controller';

export interface UniversalAnnotatorState {
  draft: VisualReviewFeedbackDraft;
  selectedAnnotationId: string | null;
  mode: VisualReviewAnnotationMode;
}

export interface UniversalAnnotatorResult {
  markdown: string;
  workerMessage: string;
  annotations: VisualReviewAnnotation[];
  overallNote: string;
}

export type UniversalAnnotatorAction =
  | { type: 'reset' }
  | { type: 'set-mode'; mode: VisualReviewAnnotationMode }
  | { type: 'add-annotation'; input: VisualReviewAnnotationInput }
  | { type: 'select-annotation'; annotationId: string | null }
  | { type: 'move-annotation'; annotationId: string; delta: { x: number; y: number } }
  | { type: 'update-annotation'; annotationId: string; patch: { body?: string; color?: string } }
  | { type: 'remove-annotation'; annotationId: string }
  | { type: 'set-overall-note'; body: string };

const UNIVERSAL_TARGET = {
  surfaceId: UNIVERSAL_SURFACE_ID,
  captureId: UNIVERSAL_CAPTURE_ID,
};

export function initialUniversalAnnotatorState(): UniversalAnnotatorState {
  return {
    draft: emptyVisualReviewDraft(),
    selectedAnnotationId: null,
    mode: 'point',
  };
}

export function universalAnnotatorReducer(
  state: UniversalAnnotatorState,
  action: UniversalAnnotatorAction,
): UniversalAnnotatorState {
  switch (action.type) {
    case 'reset':
      return initialUniversalAnnotatorState();
    case 'set-mode':
      return state.mode === action.mode ? state : { ...state, mode: action.mode };
    case 'add-annotation': {
      const { draft, annotation } = addVisualReviewAnnotation(
        state.draft,
        UNIVERSAL_TARGET,
        action.input,
      );
      return annotation ? { ...state, draft, selectedAnnotationId: annotation.id } : state;
    }
    case 'select-annotation':
      return state.selectedAnnotationId === action.annotationId
        ? state
        : { ...state, selectedAnnotationId: action.annotationId };
    case 'move-annotation':
      return {
        ...state,
        draft: moveVisualReviewAnnotation(state.draft, action.annotationId, action.delta),
      };
    case 'update-annotation':
      return {
        ...state,
        draft: updateVisualReviewAnnotation(state.draft, action.annotationId, action.patch),
      };
    case 'remove-annotation':
      return {
        ...state,
        draft: removeVisualReviewAnnotation(state.draft, action.annotationId),
        selectedAnnotationId:
          state.selectedAnnotationId === action.annotationId ? null : state.selectedAnnotationId,
      };
    case 'set-overall-note':
      return {
        ...state,
        draft: setVisualReviewSurfaceNote(state.draft, UNIVERSAL_SURFACE_ID, action.body),
      };
  }
}

export function universalAnnotatorOverallNote(state: UniversalAnnotatorState): string {
  return state.draft.surfaceNotes[UNIVERSAL_SURFACE_ID] ?? '';
}

export function universalAnnotatorSelectedAnnotation(
  state: UniversalAnnotatorState,
): VisualReviewAnnotation | null {
  if (!state.selectedAnnotationId) return null;
  return (
    state.draft.annotations.find((annotation) => annotation.id === state.selectedAnnotationId) ??
    null
  );
}

export function buildUniversalAnnotatorResult(
  target: UniversalImageTarget,
  state: UniversalAnnotatorState,
): UniversalAnnotatorResult | null {
  const overallNote = universalAnnotatorOverallNote(state);
  const input = {
    label: target.label,
    artifactPath: target.artifactPath,
    width: target.width,
    height: target.height,
    runId: target.runId,
    recipeRunId: target.recipeRunId,
    bundleDigest: target.bundleDigest,
    annotations: state.draft.annotations,
    overallNote,
  };
  if (!hasUniversalVisualFeedback(input)) return null;
  return {
    markdown: formatUniversalVisualFeedback(input),
    workerMessage: formatUniversalVisualFeedbackForWorker(input),
    annotations: state.draft.annotations,
    overallNote,
  };
}
