import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

import type { Run } from '@farmslot/protocol';

import { firstOutputFixture } from '../evals/first-output.test-support.js';
import { freezeEvalFirstOutputPackage } from '../evals/package-store.js';
import { deleteTestRunIfPresent } from '../run-engine/test-fixtures.js';
import { createRun, getRun, updateRun } from '../runs/store.js';
import { runSessionArchiveDir } from '../runs/store/paths.js';

import { externalGradesFile } from './external-grades.js';
import { runEpisodeDir } from './run-episode.js';

const TRANSCRIPT = [
  {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'yarn test' } }],
    },
  },
  {
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'a',
          is_error: true,
          content: "EPERM: can't create temp file",
        },
      ],
    },
  },
];

/** A frozen, ungraded trial at its last step, with a retained worker transcript. */
export async function frozenTrial(
  t: TestContext,
  options: {
    slotId?: string;
    postFreezeDebrief?: true;
    /** The review step's outputs; a passing judge by default. */
    review?: Record<string, unknown>;
  } = {},
): Promise<{ run: Run; interviews: () => Promise<string[]> }> {
  const root = await mkdtemp(path.join(tmpdir(), 'post-freeze-debrief-'));
  const created = createRun({
    project: 'debrief-fixture',
    flowType: 'fix-bug',
    mode: 'autonomous',
    ticketOrPr: `EVAL-DEBRIEF-${path.basename(root)}`,
    completionPolicy: 'artifact-only',
    lane: 'comparison',
    variant: 'debrief',
  });
  const interviewDir = path.join(runEpisodeDir(), 'interviews', created.id);
  t.after(async () => {
    deleteTestRunIfPresent(created.id);
    for (const target of [
      root,
      interviewDir,
      runSessionArchiveDir(created.id),
      externalGradesFile(created.id),
    ])
      await rm(target, { recursive: true, force: true });
  });
  const bytes = TRANSCRIPT.map((record) => JSON.stringify(record)).join('\n');
  const contextId = 'debrief-worker';
  const archiveDir = path.join(runSessionArchiveDir(created.id), contextId, 'session-1');
  await mkdir(archiveDir, { recursive: true });
  await writeFile(path.join(archiveDir, 'transcript.jsonl'), bytes);
  const fixture = await firstOutputFixture(root, created);
  await writeFile(
    path.join(path.dirname(fixture.taskFile!), 'artifacts/learnings.md'),
    'Worker learnings\n',
  );
  const experiment = fixture.engineState!.evalExperiment!;
  updateRun(created.id, {
    taskFile: fixture.taskFile,
    status: 'completing',
    slotId: options.slotId ?? null,
    engineState: {
      ...fixture.engineState,
      evalExperiment: {
        ...experiment,
        ...(options.postFreezeDebrief ? { postFreezeDebrief: true } : {}),
      },
    },
    agentContexts: [
      {
        id: contextId,
        role: 'fix-bug',
        label: 'Fix bug',
        slotId: options.slotId ?? null,
        runId: created.id,
        runner: 'claude',
        status: 'complete',
        updatedAt: created.createdAt,
        runnerSessionArchive: {
          status: 'captured',
          runner: 'claude',
          sessionKey: 'session-1',
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      },
    ],
    steps: created.steps.map((step) => ({
      ...step,
      status: 'done',
      ...(step.name === 'review'
        ? {
            outputs: options.review ?? { verdict: 'pass', retryCount: 0 },
          }
        : {}),
    })),
  });
  await freezeEvalFirstOutputPackage(getRun(created.id)!, {});
  return {
    run: getRun(created.id)!,
    interviews: async () => {
      try {
        const files = (await readdir(interviewDir)).filter((file) => file.endsWith('.md'));
        return await Promise.all(
          files.map(
            async (file) => `${file}\n${await readFile(path.join(interviewDir, file), 'utf8')}`,
          ),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    },
  };
}
