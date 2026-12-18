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

/** Badge label for an eval candidate run: the carrier flow it replays, e.g. `EVAL · QA`. */
export function evalCandidateLabel(flow: string): string {
  return `EVAL · ${flowLabel(flow)}`;
}
