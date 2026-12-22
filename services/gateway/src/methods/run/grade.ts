// A person's grade of a finished run, kept on the run and beside its artifacts.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  Events,
  type HumanGrade,
  isTerminalRunStatus,
  type Run,
  type RunGetGradeParams,
  type RunGetGradeResult,
  type RunGradeParams,
  type RunGradeResult,
} from '@farmslot/protocol';

import { requestTrialDebrief } from '../../run-lifecycle/episode-capture-effect.js';
import { getRun, updateRun } from '../../runs/store.js';

type Emit = (event: string, payload: unknown) => void;

export function runGrade(params: RunGradeParams, emit: Emit): RunGradeResult {
  const existing = getRun(params.runId);
  if (!existing) throw new Error(`Run not found: ${params.runId}`);

  if (!isTerminalRunStatus(existing.status)) {
    throw new Error(`Can only grade completed runs (status=${existing.status})`);
  }

  const run = updateRun(params.runId, { humanGrade: params.grade });

  // Also write grade.json for backward compat with FINE-TUNING.md scripts
  writeGradeArtifact(existing, params.grade);

  emit(Events.RUN_UPDATED, { run });
  requestTrialDebrief(run);
  return { run };
}

export function runGetGrade(params: RunGetGradeParams): RunGetGradeResult {
  const existing = getRun(params.runId);
  if (!existing) throw new Error(`Run not found: ${params.runId}`);
  return { grade: existing.humanGrade ?? null };
}

async function writeGradeArtifact(run: Run, grade: HumanGrade): Promise<void> {
  if (!run.taskFile) return;
  try {
    const taskDir = path.dirname(run.taskFile);
    const artifactsDir = path.join(taskDir, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    await writeFile(path.join(artifactsDir, 'grade.json'), JSON.stringify(grade, null, 2), 'utf-8');
  } catch (err) {
    console.warn(`[run] grade artifact write failed: ${(err as Error).message}`);
  }
}
