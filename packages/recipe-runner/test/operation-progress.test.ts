import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  OperationRecord,
  readOperationProgress,
  readOperations,
} from '../src/runtime/operation.js';

test('an operation counts its stages and keeps the last three finished ones, oldest first', (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setInterval'],
    now: Date.parse('2026-12-02T10:00:00.000Z'),
  });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'operation-progress-'));
  try {
    const record = new OperationRecord(directory, 'run', directory);
    for (const stage of [
      'open-home',
      'open-market',
      'size-order',
      'submit-order',
      'assert-position',
    ]) {
      record.stage(stage);
      t.mock.timers.tick(1_000);
    }
    record.stage('assert-position'); // the same stage again is not a new step
    record.finish(0);

    const [stored] = readOperations(directory);
    const progress = readOperationProgress(stored);
    assert.ok(progress);
    assert.equal(progress.stageCount, 5);
    assert.deepEqual(
      progress.recentStages.map((entry) => entry.stage),
      ['open-market', 'size-order', 'submit-order'],
    );
    assert.deepEqual(progress.recentStages[0], {
      stage: 'open-market',
      startedAt: '2026-12-02T10:00:01.000Z',
      finishedAt: '2026-12-02T10:00:02.000Z',
    });
    assert.equal(stored.stage, 'assert-position');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a record without progress fields, or with malformed ones, reads as no progress', () => {
  const base = {
    schemaVersion: 1 as const,
    id: '00000000-0000-4000-8000-000000000000',
    command: 'run',
    target: '/tmp/x',
    pid: 1,
    startedAt: '2026-12-02T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    status: 'running' as const,
    logPath: '/tmp/x.log',
  };
  assert.equal(readOperationProgress(base), undefined);
  assert.equal(readOperationProgress({ ...base, stageCount: 0 }), undefined);
  const kept = readOperationProgress({
    ...base,
    stageCount: 2,
    recentStages: [
      {
        stage: 'ok',
        startedAt: '2026-12-02T10:00:00.000Z',
        finishedAt: '2026-12-02T10:00:01.000Z',
      },
      { stage: 'bad', startedAt: 'not a date', finishedAt: '2026-12-02T10:00:01.000Z' },
    ],
  });
  assert.deepEqual(
    kept?.recentStages.map((entry) => entry.stage),
    ['ok'],
  );
});
