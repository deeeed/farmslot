// Seeds the private gateway of prove-evals-live.mjs: 600 trials of 48 cases over 13 waves, each wave
// with another setup, so every case was relaunched many times. Nothing here is a real run.
import { writeFileSync } from 'node:fs';

import type { Run } from '@farmslot/protocol';

import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const CASES = 48;
/** prove-run-list-delta.mjs asks for more live runs than one list page used to hold. */
const TRIALS = Number(process.env.EVALS_PROOF_TRIALS ?? 600);
const START = Date.parse('2026-11-01T08:00:00.000Z');
const AREAS = ['cart total', 'refund receipt', 'login redirect', 'search paging', 'price chart'];
/** What each wave changed over the one before it. */
const WAVES: { model: string; effort: string; libraries: string[]; skills: string }[] = [
  { model: 'gpt-6', effort: 'high', libraries: [], skills: '1' },
  { model: 'gpt-6.3', effort: 'high', libraries: [], skills: '1' },
  { model: 'gpt-6.3', effort: 'xhigh', libraries: [], skills: '1' },
  { model: 'gpt-6.3', effort: 'xhigh', libraries: ['core'], skills: '1' },
  { model: 'gpt-6.3', effort: 'xhigh', libraries: ['core', 'assets'], skills: '2' },
  { model: 'gpt-6.3', effort: 'xhigh', libraries: ['core', 'assets'], skills: '2' },
];

const ids: string[] = [];
for (let index = 0; index < TRIALS; index++) {
  const number = index % CASES;
  const wave = Math.floor(index / CASES);
  const setup = WAVES[wave % WAVES.length];
  const { id } = createRun({
    flowType: 'fix-bug',
    project: 'demo',
    ticketOrPr: 'EVAL-40A1B2C3D4E5',
    mode: 'interactive',
  });
  const run = getRun(id)!;
  const status: Run['status'] = index >= TRIALS - 4 ? 'blocked' : index % 7 ? 'done' : 'failed';
  updateRun(id, {
    status,
    createdAt: new Date(START + index * 3_600_000).toISOString(),
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    effort: setup.effort,
    skillsSourceOverride: {
      mode: 'ref',
      requestedRef: 'main',
      resolvedSha: setup.skills.repeat(40),
      dirty: false,
      digest: setup.skills.repeat(64),
      resolvedPath: '/tmp/proof-skills',
    },
    metrics: {
      ...run.metrics,
      runner: 'codex',
      model: setup.model,
      sessionTurns: 10 + (index % 30),
      durationMs: 60_000 * (4 + (index % 25)),
    },
    engineState: {
      evalExperiment: {
        experimentId: `experiment-${index}`,
        experimentKey: `key-${index}`,
        experimentManifestPath: '/tmp/proof-experiment.json',
        packagePath: '/tmp/proof-package.json',
        candidateStrategyFingerprint: `fingerprint-${wave}`,
        trialId: `trial-${index}`,
        display: {
          caseId: `case-${number}`,
          caseLabel: `example/shop#${100 + number}`,
          sourceKind: 'merged-pr',
          sourceRepo: 'example/shop',
          sourcePrNumber: 100 + number,
          sourceTitle: `fix: ${AREAS[number % AREAS.length]} for order type ${number}`,
          sourceUrl: `https://github.com/example/shop/pull/${100 + number}`,
          trialLabel: `Wave ${wave + 1}`,
          armLibraries: setup.libraries,
          blind: true,
          taskSummary: '',
        },
      },
    },
  });
  await persistRunNow(getRun(id)!, 'evals live proof seed');
  ids.push(id);
}
writeFileSync(process.argv[2]!, JSON.stringify({ total: TRIALS, cases: CASES, ids }));
process.exit(0);
