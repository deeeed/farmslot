import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type ReviewInterdiffReceipt,
  type ReviewWorkspaceBinding,
  type ReviewWorkspaceSubject,
  type Run,
  TASK_DIRECTORY_LAYOUT,
} from '@farmslot/protocol';

import {
  type FrozenTicketContext,
  ticketContextInputArtifactPaths,
  writeFrozenTicketContext,
} from '../review/ticket-context.js';

import type { PreparedReviewCoverage } from './coverage.js';

const SUBJECT = 'inputs/review-subject.json';
const INTERDIFF = TASK_DIRECTORY_LAYOUT.reviewInterdiff.relativePath;

export function reviewInputArtifactPathsForSnapshot(snapshot: {
  workspace: Pick<ReviewWorkspaceBinding, 'support'>;
  files: ReadonlyArray<{ path: string }>;
}): string[] {
  const base = [SUBJECT, 'inputs/instruction-manifest.json'];
  const support = snapshot.workspace.support ? ['inputs/review-support.json'] : [];
  const staticExtras = snapshot.files
    .filter((file) =>
      [
        'inputs/prior-review.json',
        'inputs/warm-delta.json',
        'inputs/prior-review-coverage.json',
        INTERDIFF,
      ].includes(file.path),
    )
    .map((file) => file.path);
  return [...base, ...ticketContextInputArtifactPaths(snapshot.files), ...support, ...staticExtras];
}

export async function writeStaticReviewBundleSidecars(input: {
  bundleDir: string;
  run: Run & { reviewWorkspace: ReviewWorkspaceBinding };
  subject: ReviewWorkspaceSubject;
  ticketContext: FrozenTicketContext | null;
  guidanceManifest: Array<{ path: string; sha256: string }>;
  coverage?: PreparedReviewCoverage;
  delta?: { interdiff?: ReviewInterdiffReceipt; rangeDiff?: string | null };
}): Promise<void> {
  const { bundleDir, run, subject, ticketContext, guidanceManifest, coverage, delta } = input;
  await writeFile(path.join(bundleDir, SUBJECT), `${JSON.stringify(subject, null, 2)}\n`);
  await writeFrozenTicketContext(bundleDir, ticketContext);
  if (run.reviewWorkspace.support)
    await writeFile(
      path.join(bundleDir, 'inputs/review-support.json'),
      `${JSON.stringify(run.reviewWorkspace.support, null, 2)}\n`,
    );
  await writeFile(
    path.join(bundleDir, 'inputs/instruction-manifest.json'),
    `${JSON.stringify({ domain: run.domain ?? null, executionTemplate: run.executionTemplate, files: guidanceManifest, ...(coverage ? { reviewCoverage: coverage.policy } : {}) }, null, 2)}\n`,
  );
  if (delta?.interdiff)
    await writeFile(
      path.join(bundleDir, INTERDIFF),
      JSON.stringify(
        { version: 1, receipt: delta.interdiff, rangeDiff: delta.rangeDiff ?? null },
        null,
        2,
      ) + '\n',
    );
  if (coverage?.priorIndexBytes)
    await writeFile(
      path.join(bundleDir, 'inputs/prior-review-coverage.json'),
      coverage.priorIndexBytes,
    );
  if (coverage?.packet)
    await writeFile(
      path.join(bundleDir, 'inputs/warm-delta.json'),
      JSON.stringify(coverage.packet, null, 2) + '\n',
    );
  if (run.repeatReviewContext)
    await writeFile(
      path.join(bundleDir, 'inputs/prior-review.json'),
      `${JSON.stringify(run.repeatReviewContext, null, 2)}\n`,
    );
}
