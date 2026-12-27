// Seeds the private gateway of prove-evidence-layout.mjs before it boots: a feature run whose
// baseline recipe run sorts before its latest valid attempt, the same run without criterion links,
// and QA of a bug fix whose package retains its Before captures. Run in the gateway's environment.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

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
  { text: 'The receipt lists the fee.', proofMode: 'visual' },
  { text: 'The fee constant lives in one config file.', proofMode: 'review' },
  { text: 'Unit tests cover the rounding rule.', proofMode: 'review' },
];

/** A feature run: a failed baseline, then an attempt with a still per visual criterion. */
async function featureRun(ticketOrPr: string, linked: boolean): Promise<string> {
  const task = await newTask(root, ticketOrPr.toLowerCase());
  const artifacts = path.join(task, 'artifacts');
  await writePackage(
    CRITERIA,
    path.join(artifacts, 'recipe-baseline-run'),
    'baseline-attempt',
    [{ file: 'screenshots/baseline.png', bytes: png([120, 30, 30], 0.1) }],
    { status: 'fail' },
  );
  const shots = [1, 2, 3].map((ac) => ({
    file: `screenshots/ac${ac}-after.png`,
    bytes: png([20, 70 + 40 * ac, 90], ac / 3),
  }));
  await writePackage(CRITERIA, path.join(artifacts, ATTEMPT), 'latest-attempt', shots);
  await writeFile(
    path.join(artifacts, 'evidence-manifest.json'),
    JSON.stringify({
      version: 1,
      standalone: shots.map(({ file }, index) => ({
        label: `Result ${index + 1}`,
        file: `${ATTEMPT}/${file}`,
        ...(linked ? { covers: [`AC-${index + 1}`] } : {}),
      })),
    }),
  );
  return outputReviewRun(ticketOrPr, task);
}

/** QA of a bug fix on frozen revisions, with the bug recorded on the base one. */
async function bugFixRun(ticketOrPr: string): Promise<string> {
  const task = await newTask(root, ticketOrPr.toLowerCase());
  const shot = (role: 'before' | 'after', ac: number): Shot => ({
    file: `screenshots/ac${ac}-${role}.png`,
    bytes: png(role === 'before' ? [150, 40, 40] : [30, 120, 60], role === 'before' ? 0.2 : 0.9),
    capture: { ac: `AC-${ac}`, role, sourceCommit: role === 'before' ? BASE : HEAD },
  });
  const baseline = path.join(root, `${ticketOrPr}-baseline`);
  await writePackage(CRITERIA, baseline, 'before-fix', [shot('before', 1), shot('before', 2)]);
  const attempt = path.join(task, 'artifacts', ATTEMPT);
  await writePackage(
    CRITERIA,
    attempt,
    'after-fix',
    [shot('after', 1), shot('after', 2), shot('after', 3)],
    {
      baseline,
    },
  );
  return outputReviewRun(ticketOrPr, task, { qaSource: { baseSha: BASE, headSha: HEAD } });
}

await writeFile(
  output,
  JSON.stringify({
    feature: await featureRun('PROOF-FEATURE', true),
    unlinked: await featureRun('PROOF-UNLINKED', false),
    bugFix: await bugFixRun('PROOF-FIX'),
  }),
);
process.exit(0);
