import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { priorQaInput, qaDeltaInput, type Run } from '@farmslot/protocol';

import { settleQaDelta } from '../qa/delta-policy.js';
import { explicitPriorQa } from '../qa/lineage.js';
import { readRegularDraft } from '../qa/prior-artifacts.js';

async function verifyRetry(dir: string, files: Map<string, string>) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const remaining = new Set(files.keys());
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    const name = path.relative(dir, path.join(entry.parentPath, entry.name));
    if (
      !entry.isFile() ||
      !remaining.delete(name) ||
      (await readRegularDraft(dir, name)) !== files.get(name)
    )
      throw new Error('Prior QA inputs changed during retry');
  }
  if (remaining.size) throw new Error('Incomplete prior QA inputs on retry');
}

export async function stagePriorQaSidecars(task: string, run: Run) {
  const prior = run.priorQa;
  const blind = run.engineState?.evalExperiment?.blind?.proof;
  const inputs = path.join(await realpath(task), 'inputs');
  if (!(await lstat(inputs)).isDirectory()) throw new Error('Unsafe QA inputs directory');
  const dir = path.join(inputs, 'prior-qa');
  const existing = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    // The first initialization has no staged drafts.
    if (error.code !== 'ENOENT') throw error;
  });
  if (blind && (existing || prior || run.qaMode === 'warm'))
    throw new Error('Blind proof evals cannot receive prior QA inputs');
  if (!prior) {
    if (existing || run.qaMode === 'warm') throw new Error('Missing admitted prior QA reference');
    return;
  }
  const source = await explicitPriorQa(
    {
      flowType: run.flowType,
      project: run.project,
      ticketOrPr: run.ticketOrPr,
      qaProfileId: run.qa?.profile.id,
    },
    prior.runId,
  );
  const { reference, data } = source;
  const input = priorQaInput(prior);
  if (!isDeepStrictEqual(priorQaInput(reference), input))
    throw new Error('Prior QA reference changed after admission');
  // A retained-bundle backfill after admission must not swap the admitted draft bytes.
  if (reference.draftsDigest !== prior.draftsDigest)
    throw new Error('Prior QA drafts changed after admission');
  const { files, priorCaseOutcomes } = data;
  files.set(
    'manifest.json',
    JSON.stringify(
      {
        schemaVersion: 1,
        priorRunId: prior.runId,
        priorHeadSha: prior.headSha,
        priorBaseSha: prior.baseSha,
        priorProofDigest: prior.proofDigest ?? null,
        priorStatus: prior.priorStatus,
        stagedFiles: [...files.keys()].sort(),
        priorCaseOutcomes,
      },
      null,
      2,
    ) + '\n',
  );
  if (existing) {
    if (!existing.isDirectory()) throw new Error('Unsafe prior QA destination');
    await verifyRetry(dir, files);
  } else {
    const temp = await mkdtemp(path.join(inputs, '.prior-qa-'));
    try {
      for (const [name, text] of files) {
        const file = path.join(temp, name);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, text, { flag: 'wx', mode: 0o600 });
      }
      await rename(temp, dir);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  return { ...input, ...qaDeltaInput(await settleQaDelta(run, prior, source)) };
}
