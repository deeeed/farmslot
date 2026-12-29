import { colors } from './palette';

export const FLOW_COLORS: Record<string, string> = {
  'fix-bug': colors.statusFail,
  'review-pr': '#06b6d4',
  qa: '#14b8a6',
  dev: colors.accent,
  'pr-complete': '#8b5cf6',
  'update-branch': '#f59e0b',
};

export const FLOW_LABELS: Record<string, string> = {
  'fix-bug': 'BUG',
  'review-pr': 'REV',
  qa: 'QA',
  dev: 'DEV',
  'pr-complete': 'PRC',
  'update-branch': 'UPD',
};

export function flowColor(flow: string): string {
  return FLOW_COLORS[flow] ?? colors.textMuted;
}

export function flowLabel(flow: string): string {
  return FLOW_LABELS[flow] ?? '???';
}

/** Badge label for an eval candidate run: `EVAL · REVIEW`, else the flow it replays. */
export function evalCandidateLabel(flow: string, trialKind?: 'review'): string {
  return trialKind === 'review' ? 'EVAL · REVIEW' : `EVAL · ${flowLabel(flow)}`;
}

/** Badge color for an eval candidate run: the color its kind of work has in a regular dispatch. */
export function evalCandidateColor(flow: string, trialKind?: 'review'): string {
  return flowColor(trialKind === 'review' ? 'review-pr' : flow);
}
