// Seeds the private gateway of prove-visual-first-evidence.mjs before it boots: a bug-fix QA run
// with over 140 documents that sort ahead of its captures, a failed attempt, an attempt with
// Before/After stills and two recordings; and a run with documents only. The good attempt has
// screenshots with recorded step facts, one with only a generated name, and agent preview copies.
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { getRun, persistRunNow, updateRun } from '../../../services/gateway/src/runs/store.js';

import {
  ATTEMPT,
  type Criterion,
  newTask,
  outputReviewRun,
  type Shot,
  writePackage,
} from './lib/evidence-run-fixture.mjs';
import { png } from './lib/proof-png.mjs';

const output = process.argv[2]!;
const root = path.dirname(output);
const BASE = '1'.repeat(40);
const HEAD = '2'.repeat(40);
const CRITERIA: readonly Criterion[] = [
  { text: 'The balance row shows the new total.', proofMode: 'visual' },
  { text: 'The confirm button is enabled after a valid amount.', proofMode: 'visual' },
  { text: 'The rounding rule lives in one file.', proofMode: 'review' },
];

async function writeDocuments(task: string): Promise<void> {
  const names = ['ac-matrix.md', 'approach.md', 'coverage.md'];
  for (let index = 0; index < 140; index++)
    names.push(`audit-${String(index).padStart(3, '0')}.json`);
  await Promise.all(
    names.map((name) =>
      writeFile(
        path.join(task, 'artifacts', name),
        name.endsWith('.md') ? `# ${name}\n` : JSON.stringify({ name }),
      ),
    ),
  );
}

/** Metadata the captures must stay ahead of. */
async function finish(id: string): Promise<string> {
  const run = getRun(id)!;
  updateRun(id, {
    metrics: { ...run.metrics, runner: 'claude', model: 'sonnet', costEstimate: 4.2 },
  });
  await persistRunNow(getRun(id)!, 'visual-first proof seed');
  return id;
}

async function captureRun(ticketOrPr: string): Promise<string> {
  const task = await newTask(root, ticketOrPr.toLowerCase());
  const artifacts = path.join(task, 'artifacts');
  await writeDocuments(task);
  const shot = (role: 'before' | 'after', ac: number): Shot => ({
    file: `screenshots/ac${ac}-${role}.png`,
    bytes: png(role === 'before' ? [150, 40, 40] : [30, 120, 60], ac / 3),
    capture: { ac: `AC-${ac}`, role, sourceCommit: role === 'before' ? BASE : HEAD },
    intent: `Show criterion ${ac} ${role} the fix`,
  });
  const baseline = path.join(root, `${ticketOrPr}-baseline`);
  await writePackage(CRITERIA, baseline, 'before-fix', [shot('before', 1), shot('before', 2)]);
  await writePackage(
    CRITERIA,
    path.join(artifacts, 'recipe-runs/20260101000000000-1'),
    'failed-attempt',
    [{ file: 'screenshots/failed.png', bytes: png([120, 30, 30], 0.1) }],
    { status: 'fail' },
  );
  const extra = Array.from(
    { length: 6 },
    (_, index): Shot => ({
      file: `screenshots/${index === 5 ? '011-fail-show-the-swap-quote' : `screen-${index + 1}`}.png`,
      bytes: png([20, 60 + 20 * index, 140], index / 6),
      ...(index === 0 ? { intent: 'Wait for USDC token details' } : {}),
      ...(index === 2 ? { intent: 'Enter a valid amount', attachedTo: 'AC-2' } : {}),
    }),
  );
  await writePackage(
    CRITERIA,
    path.join(artifacts, ATTEMPT),
    'after-fix',
    [shot('after', 1), shot('after', 2), ...extra],
    { baseline },
  );
  const previews = path.join(artifacts, ATTEMPT, 'screenshots/agent-previews');
  await mkdir(previews);
  for (const { file, bytes } of extra)
    await writeFile(path.join(previews, `${path.basename(file, '.png')}.webp`), bytes);
  await mkdir(path.join(artifacts, 'recordings'), { recursive: true });
  for (const [name, pattern] of [
    ['flow.mp4', 'testsrc2'],
    ['swap.mp4', 'smptebars'],
  ])
    execFileSync('ffmpeg', [
      ...['-v', 'error', '-y', '-f', 'lavfi', '-i', `${pattern}=s=390x844:d=2:r=10`],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'],
      path.join(artifacts, 'recordings', name!),
    ]);
  return finish(
    await outputReviewRun(ticketOrPr, task, { qaSource: { baseSha: BASE, headSha: HEAD } }),
  );
}

async function documentRun(ticketOrPr: string): Promise<string> {
  const task = await newTask(root, ticketOrPr.toLowerCase());
  await writeDocuments(task);
  return finish(await outputReviewRun(ticketOrPr, task));
}

await writeFile(
  output,
  JSON.stringify({
    captures: await captureRun('PROOF-CAPTURES'),
    documents: await documentRun('PROOF-DOCUMENTS'),
  }),
);
process.exit(0);
