import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { taskInit } from '@farmslot/agent-runtime';
import type { Run } from '@farmslot/protocol';

/** Exercise gateway data composition and the shared renderer without a worker RPC. */
export async function writeTaskFixture(
  run: Run,
  options?: Parameters<typeof import('./writer.js').writeTaskFile>[1],
): Promise<string> {
  const { initializeWrittenTask, writeTaskFile } = await import('./writer.js');
  const taskFile = await writeTaskFile(run, options);
  await initializeWrittenTask(
    { ...run, taskFile },
    {
      initializeTask: async (_slot, directory, input) => {
        // Like the node, stage a trial's transported template bytes outside the task.
        const staged = await mkdtemp(path.join(os.tmpdir(), 'task-fixture-template-'));
        try {
          const selection = structuredClone(input.template);
          if (input.candidateTemplateMarkdown !== undefined) {
            selection.entry.path = path.join(staged, 'candidate-template.md');
            await writeFile(selection.entry.path, input.candidateTemplateMarkdown);
          }
          const result = await taskInit({
            ...input.task,
            taskDir: directory,
            template: { sources: [], selection },
          });
          return result.executionTemplate;
        } finally {
          await rm(staged, { recursive: true, force: true });
        }
      },
    },
  );
  return taskFile;
}
