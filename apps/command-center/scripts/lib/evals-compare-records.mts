// Outputs, reviews and usage as the gateway records them, for evals-compare-proof-fixture.mts.
import { createHash } from 'node:crypto';

import { readBenchPatch, type ReviewAttempt, type RunnerSessionUsage } from '@farmslot/protocol';

export const sha = (letter: string) => letter.repeat(40);
export const BASE = sha('a');
export const createdAt = '2026-01-02T03:04:05.000Z';
export const diffOf = (text: string, name: string, headSha: string) => {
  const { files, totals } = readBenchPatch(text, null);
  return {
    source: 'artifact' as const,
    available: true,
    files: files.length,
    additions: totals!.additions,
    deletions: totals!.deletions,
    kind: 'contribution' as const,
    artifactPath: `artifacts/${name}`,
    baseSha: BASE,
    headSha,
  };
};
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export const usage = (
  role: string,
  runner: string,
  fields: Partial<RunnerSessionUsage>,
): RunnerSessionUsage => ({
  role,
  roles: [role],
  runner,
  runnerSessionId: `${role}-${runner}-${JSON.stringify(fields).length}`,
  identityKind: 'conversation',
  kind: 'agent',
  measuredAt: createdAt,
  source: 'runner-transcript',
  ...fields,
});
export const tools = (toolCalls: number, compactions: number): RunnerSessionUsage['toolUsage'] => ({
  attribution: 'issuedAt',
  toolCalls,
  toolCallsByName: { shell: toolCalls },
  toolCallsBeforeFirstMark: null,
  untimedToolCalls: 0,
  steps: [],
  compactions,
});

export const firstOutput = (text: string, name: string, headSha: string) => ({
  headSha,
  capturedAt: createdAt,
  diffPath: name,
  diffSha256: digest(text),
  patchId: digest(text).slice(0, 40),
  diff: diffOf(text, name, headSha),
});
export const attempt = (
  loopNumber: number,
  verdict: ReviewAttempt['verdict'],
  issues: ReviewAttempt['issues'],
): ReviewAttempt => ({
  mode: 'agent',
  loopNumber,
  verdict,
  unresolvedCount: issues!.length,
  issues,
});
export const issue = (severity: 'blocker' | 'minor' | 'nit', description: string) => ({
  severity,
  description,
  file: 'src/cart.ts',
  line: 2,
});
