// graph-options.ts - allowed values for `farmslot graph` option parsing.

export const FAILURE_POLICIES = ['halt', 'skip-dependents', 'isolate'] as const;
export const EDGE_CONDITIONS = [
  'family-done',
  'merged',
  'published',
  'manual',
  'reference-status',
] as const;
export const UNLOCK_KINDS = ['enqueue', 'mark-ready', 'rebase-onto'] as const;
export const REFERENCE_KINDS = [
  'jira',
  'github-pr',
  'github-issue',
  'package-release',
  'artifact',
  'manual',
  'url',
  'other',
] as const;
export const REFERENCE_STATUSES = [
  'unknown',
  'pending',
  'blocked',
  'satisfied',
  'failed',
  'waived',
] as const;
export const GATE_DECISIONS = ['approved', 'rejected', 'waived'] as const;
