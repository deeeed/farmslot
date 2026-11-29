import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { parseProjectDebriefConfig } from '@farmslot/protocol';

import { resolveProjectDebriefPromptOverride, resolveTaskDebriefPrompt } from '../src/index.js';

const PROJECT_DIR = path.join(import.meta.dirname, '../../../projects/farmslot-farm');

test('committed farmslot-farm debrief prompt resolves as the project Level-2 prompt', () => {
  const configPath = path.join(PROJECT_DIR, 'project.json');
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as { debrief?: unknown };
  const debrief = parseProjectDebriefConfig(raw.debrief, configPath);
  assert.deepEqual(debrief, { promptFile: 'templates/debrief.md', askOnClean: true });

  const override = resolveProjectDebriefPromptOverride({
    projectDir: PROJECT_DIR,
    projectPromptFile: debrief.promptFile,
  });
  assert.deepEqual(override, {
    filePath: 'templates/debrief.md',
    rootDir: PROJECT_DIR,
    source: 'project',
  });
  const prompt = resolveTaskDebriefPrompt(override);
  assert.equal(prompt.source, 'project');
  assert.equal(prompt.path, 'templates/debrief.md');
  assert.match(prompt.sha256, /^[0-9a-f]{64}$/);
  for (const section of [
    /Checklist friction/,
    /Tool-call churn/,
    /Test and CI flakes/,
    /workflow candidate/,
  ])
    assert.match(prompt.text, section);
});
