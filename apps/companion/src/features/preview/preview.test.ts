import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as fixtures from './preview-fixtures';
import { previewDecisionOutcome, previewProgress, toggled } from './preview-model';

const text = JSON.stringify(fixtures);

test('sample data holds only generic example names', () => {
  assert.doesNotMatch(text, /metamask|consensys|siteed|deeeed|biggy|macwork|macpro/i);
  assert.doesNotMatch(text, /https?:|wss?:|\.local\b|\.ts\.net|\b\d{1,3}(?:\.\d{1,3}){3}\b|@/i);
  const repositories = [...text.matchAll(/"project":"([^"]+)"/g)].map((match) => match[1]);
  assert.ok(repositories.length > 0);
  for (const repository of repositories) assert.match(repository ?? '', /^acme\//);
});

test('the preview reaches no store, cache, gateway client or storage', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const sources = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
    (file) => /\.tsx?$/.test(file) && !file.endsWith('.test.ts'),
  );
  assert.ok(sources.length >= 5);
  for (const file of sources) {
    const source = readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(
      source,
      /from '[^']*(?:\/store\/|resource-cache|gateway-|async-storage|secure-store|run-collections)|\bfetch\(|WebSocket/,
      file,
    );
  }
});

test('every decision option explains what a live run would do', () => {
  assert.equal(previewDecisionOutcome(null), null);
  for (const option of fixtures.PREVIEW_DECISION.options)
    assert.match(previewDecisionOutcome(option.id) ?? '', /^On a live run/);
});

test('progress and disclosure state', () => {
  assert.deepEqual(previewProgress(fixtures.PREVIEW_RUN.steps), {
    done: 2,
    total: 4,
    fraction: 0.5,
  });
  assert.deepEqual(previewProgress([]), { done: 0, total: 0, fraction: 0 });
  const opened = toggled(new Set<string>(), 'a');
  assert.deepEqual([...opened], ['a']);
  assert.deepEqual([...toggled(opened, 'a')], []);
  assert.deepEqual([...opened], ['a'], 'the previous state is not changed');
});
