// Seeds the private gateway of prove-recording-steps.mjs before it boots: one run whose recipe
// recording was captured from its slot straight into the retained bundle, as completion does it.
// RECORDING_PROOF_PACKAGE names a real recipe run directory; without it a short video is generated.
// Run in the gateway's environment.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createRecordingTimeline, probeVideoTiming } from '@farmslot/recipe-runner';
import { isRunBundleMedia } from '@farmslot/run-bundle';

import { getOrchestratorTaskRoot } from '../../../services/gateway/src/core/config.js';
import { ORCHESTRATOR_LOCALITY } from '../../../services/gateway/src/core/slot-io.js';
import { captureRunOutput } from '../../../services/gateway/src/run-completion/output.js';
import { createRunArtifactAcquisition } from '../../../services/gateway/src/run-completion/retained-artifacts.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const PROJECT = 'recording-proof';
const VIDEO = 'videos/recipe-run.mp4';
const root = path.dirname(process.argv[2]!);
const json = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};

/** A 12 s recording: the fourth step fails, and three later ones start within 0.2 s. */
async function generatePackage(directory: string) {
  mkdirSync(path.join(directory, 'videos'), { recursive: true });
  const file = path.join(directory, VIDEO);
  const input = 'testsrc2=size=390x844:rate=15:duration=12';
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', input, '-pix_fmt', 'yuv420p', file]);
  const zero = Date.parse('2026-01-01T00:00:00.000Z');
  const at = (seconds: number) => new Date(zero + seconds * 1000).toISOString();
  const trace = [
    { start: 1, nodeId: 'open-home', intent: 'Open the home screen.' },
    { start: 2.7, nodeId: 'open-list', intent: 'Open the list from the home screen.' },
    { start: 4.4, nodeId: 'pick-item', intent: 'Pick the first item in the list.' },
    {
      start: 6.1,
      nodeId: 'check-total',
      intent: 'Prove the total matches the picked item, including its fee and rounding.',
    },
    { start: 7.8, nodeId: 'open-details', intent: 'Open the item details.' },
    { start: 7.9, nodeId: 'check-name', intent: 'Prove the details name the picked item.' },
    { start: 8, nodeId: 'check-fee', intent: 'Prove the details show the fee.' },
    { start: 10, nodeId: 'done', intent: 'Return to the home screen.' },
  ].map(({ start, nodeId, intent }) => ({
    nodeId,
    action: 'ui.press',
    intent,
    ok: nodeId !== 'check-total',
    startedAt: at(start),
    endedAt: at(start + 0.05),
  }));
  const clock = { source: 'proof', earliestZeroUnixMs: zero, latestZeroUnixMs: zero };
  const digest = `sha256:${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
  const timing = await probeVideoTiming(file, { clock });
  json(path.join(directory, 'trace.json'), trace);
  json(`${file}.timeline.json`, createRecordingTimeline(VIDEO, digest, timing, trace));
  json(path.join(directory, 'artifact-manifest.json'), {
    version: 1,
    runStatus: 'fail',
    artifacts: [
      { path: VIDEO, type: 'video', timelinePath: `${VIDEO}.timeline.json` },
      { path: `${VIDEO}.timeline.json`, type: 'json' },
      { path: 'trace.json', type: 'trace' },
    ],
  });
}

const projectJson = { name: PROJECT, task_dir: '.task' };
json(path.join(process.env.FARMSLOT_ROOT!, 'projects', PROJECT, 'project.json'), projectJson);
const taskDir = path.join(getOrchestratorTaskRoot(PROJECT, projectJson), 'dev/recording');
const attempt = path.join(taskDir, 'artifacts/recipe-runs/proof');
mkdirSync(attempt, { recursive: true });
writeFileSync(path.join(taskDir, 'TASK.md'), '# Recording proof\n');
writeFileSync(path.join(taskDir, 'artifacts/report.md'), '# Recording proof\n\nDone.\n');
const real = process.env.RECORDING_PROOF_PACKAGE;
if (real) cpSync(real, attempt, { recursive: true });
else await generatePackage(attempt);

const { id } = createRun({ flowType: 'dev', project: PROJECT, ticketOrPr: 'Recording proof' });
updateRun(id, { status: 'human-gating', taskFile: path.join(taskDir, 'TASK.md') });
// The mirror leaves media on the slot and only fingerprints it there.
const acquisition = createRunArtifactAcquisition(getRun(id)!);
const admit = acquisition.beforeCopy(ORCHESTRATOR_LOCALITY);
const slot = path.join(root, 'slot-media');
mkdirSync(slot);
for (const relative of readdirSync(attempt, { recursive: true, encoding: 'utf8' })) {
  if (!isRunBundleMedia(relative)) continue;
  const source = path.join(slot, relative.replaceAll(path.sep, '-'));
  renameSync(path.join(attempt, relative), source);
  await admit(source, path.join(attempt, relative));
}
await captureRunOutput(id, false, true, { acquisition });
await persistRunNow(getRun(id)!, 'recording proof seed');
json(process.argv[2]!, { run: id, video: `artifacts/recipe-runs/proof/${VIDEO}` });
