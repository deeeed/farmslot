import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  collectTaskDebrief,
  completeTaskDebrief,
  normalizeDebriefPromptMarkdown,
  readTaskDebrief,
  renderTaskDebrief,
  resolveProjectDebriefPromptOverride,
  resolveTaskDebriefPrompt,
  runTaskDebriefCli,
  TASK_DEBRIEF_PROMPT,
  validateTaskDebrief,
  writeTaskDebrief,
} from '../src/index.js';

function fixture(t: TestContext): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'task-debrief-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL('fixtures/task-debrief', import.meta.url)), directory, {
    recursive: true,
  });
  return directory;
}

test('retains receipt facts and a dispute once, and rejects a stale accepted result', (t) => {
  const directory = fixture(t);
  const request = collectTaskDebrief(directory);
  const [remark] = request.record.observations;
  assert.equal(remark?.rule, 'proof-remarked');
  assert.equal(request.record.optionalSkips[0]?.condition, 'No runtime behavior changed');
  const response = {
    requestId: request.requestId,
    answers: [
      {
        observationId: remark!.id,
        disposition: 'disputed',
        explanation: 'The second mark clarified the report. The first claim was valid.',
        counterEvidence: remark!.evidence,
      },
    ],
    workflowCandidates: [],
  };
  const record = completeTaskDebrief(request, response);
  writeTaskDebrief(directory, record);
  writeTaskDebrief(directory, record);
  assert.deepEqual(readTaskDebrief(directory, {}), record);
  assert.match(renderTaskDebrief(record), /Worker \(disputed\)/);

  assert.throws(
    () =>
      completeTaskDebrief(request, {
        ...response,
        answers: [...response.answers, ...response.answers],
      }),
    /duplicate/,
  );
  assert.throws(
    () =>
      completeTaskDebrief(request, {
        ...response,
        answers: [{ ...response.answers[0], observationId: '1'.repeat(64) }],
      }),
    /unknown/,
  );
  assert.throws(
    () =>
      completeTaskDebrief(request, {
        ...response,
        answers: [
          {
            ...response.answers[0],
            counterEvidence: [{ ...remark!.evidence[0], path: '../SIGNAL.json' }],
          },
        ],
      }),
    /schema/,
  );

  writeFileSync(path.join(directory, 'artifacts/report.md'), '# Changed result\n');
  assert.throws(() => readTaskDebrief(directory, {}), /no longer matches/);
  assert.throws(() => completeTaskDebrief(collectTaskDebrief(directory), response), /stale/);
});

test('keeps observations when the answer is blocked and detects an escaping input', (t) => {
  const directory = fixture(t);
  const request = collectTaskDebrief(directory);
  const record = completeTaskDebrief(request, {
    requestId: request.requestId,
    answers: [
      {
        observationId: request.record.observations[0]!.id,
        disposition: 'explained',
        explanation: '-----BEGIN PRIVATE KEY-----',
      },
    ],
    workflowCandidates: [],
    friction: 'This must also be omitted.',
  });
  assert.equal(record.outcome.status, 'redacted');
  assert.deepEqual(record.observations, request.record.observations);
  assert.deepEqual(record.answers, []);
  assert.equal(record.friction, undefined);

  rmSync(path.join(directory, 'SIGNAL.json'));
  symlinkSync('/dev/null', path.join(directory, 'SIGNAL.json'));
  const invalid = collectTaskDebrief(directory);
  assert.equal(invalid.record.collection.coverage.signal.status, 'invalid');
  assert.deepEqual(invalid.record.observations, []);
  assert.equal(invalid.record.identity.binding, 'advisory');
});

test('loads default debrief prompt from templates/debrief-default.md with backward-compatible digest', () => {
  const templatePath = fileURLToPath(new URL('../templates/debrief-default.md', import.meta.url));
  const diskText = normalizeDebriefPromptMarkdown(readFileSync(templatePath, 'utf8'));
  const diskSha = createHash('sha256').update(diskText).digest('hex');
  assert.equal(TASK_DEBRIEF_PROMPT.id, 'task-debrief-v1');
  assert.equal(TASK_DEBRIEF_PROMPT.sha256, diskSha);
  const resolved = resolveTaskDebriefPrompt();
  assert.equal(resolved.text, diskText);
  assert.equal(resolved.sha256, TASK_DEBRIEF_PROMPT.sha256);
  assert.equal(resolved.source, undefined);
});

test('supports custom project/template .md debrief prompt overrides and rejects traversal fail-closed', (t) => {
  const directory = fixture(t);
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'debrief-project-'));
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'debrief-outside-'));
  t.after(() => {
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  const customRel = 'templates/debrief-custom.md';
  const customBody = [
    '# Custom Project Debrief',
    'Inspect observations and respond with a task-debrief-v1 JSON object.',
  ].join('\n');
  mkdirSync(path.join(projectRoot, 'templates'), { recursive: true });
  writeFileSync(path.join(projectRoot, customRel), `${customBody}\n`, 'utf8');
  writeFileSync(path.join(outsideDir, 'secret.md'), '# Secret\n', 'utf8');
  symlinkSync(path.join(outsideDir, 'secret.md'), path.join(projectRoot, 'templates/link.md'));
  writeFileSync(path.join(projectRoot, 'templates/empty.md'), '   \n', 'utf8');
  writeFileSync(path.join(projectRoot, 'templates/not-md.txt'), 'plain text\n', 'utf8');

  const override = { filePath: customRel, rootDir: projectRoot, source: 'project' as const };
  const request = collectTaskDebrief(directory, { prompt: override });
  const expectedSha = createHash('sha256').update(customBody).digest('hex');
  assert.equal(request.record.prompt.id, 'task-debrief-v1');
  assert.equal(request.record.prompt.sha256, expectedSha);
  assert.equal(request.record.prompt.source, 'project');
  assert.equal(request.record.prompt.path, customRel);
  assert.ok(request.prompt.startsWith(customBody));

  const [remark] = request.record.observations;
  const record = completeTaskDebrief(
    request,
    {
      requestId: request.requestId,
      answers: [
        {
          observationId: remark!.id,
          disposition: 'explained',
          explanation: 'Confirmed with custom debrief prompt.',
        },
      ],
      workflowCandidates: [],
    },
    { prompt: override },
  );
  assert.equal(record.prompt.sha256, expectedSha);
  assert.equal(record.prompt.source, 'project');
  assert.equal(record.prompt.path, customRel);

  writeTaskDebrief(directory, record);
  assert.deepEqual(readTaskDebrief(directory), record);
  assert.deepEqual(readTaskDebrief(directory, { prompt: override }), record);
  assert.match(renderTaskDebrief(record), /Worker \(explained\)/);

  // Bound validation against default prompt must reject mismatched prompt SHA-256.
  assert.throws(() => readTaskDebrief(directory, {}), /Invalid debrief observation or request/);

  // Tampering a legacy/default record (no override source) must still fail unbound validation.
  const defaultRequest = collectTaskDebrief(directory);
  const defaultRecord = completeTaskDebrief(defaultRequest, {
    requestId: defaultRequest.requestId,
    answers: [
      {
        observationId: defaultRequest.record.observations[0]!.id,
        disposition: 'explained',
        explanation: 'Default prompt answer.',
      },
    ],
    workflowCandidates: [],
  });
  assert.throws(
    () =>
      validateTaskDebrief({
        ...defaultRecord,
        prompt: { id: 'task-debrief-v1', sha256: expectedSha },
      }),
    /Invalid debrief/,
  );

  // Fail-closed path traversal, non-.md, symlink, missing, and empty prompt files.
  for (const badPath of [
    '../secret.md',
    '/etc/passwd.md',
    'templates/not-md.txt',
    'templates/link.md',
    'templates/missing.md',
    'templates/empty.md',
  ]) {
    assert.throws(
      () =>
        collectTaskDebrief(directory, {
          prompt: { filePath: badPath, rootDir: projectRoot, source: 'project' },
        }),
      /Invalid debrief prompt|Task evidence path|Debrief prompt|ENOENT/,
      `Expected failure for ${badPath}`,
    );
  }
});

test('resolves project debrief prompt precedence: template > project > convention > default', (t) => {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'debrief-precedence-'));
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
  mkdirSync(path.join(projectRoot, 'templates'), { recursive: true });
  writeFileSync(path.join(projectRoot, 'templates/debrief.md'), 'Convention prompt\n', 'utf8');
  writeFileSync(path.join(projectRoot, 'templates/project.md'), 'Project prompt\n', 'utf8');
  writeFileSync(path.join(projectRoot, 'templates/template.md'), 'Template prompt\n', 'utf8');

  const fromTemplate = resolveProjectDebriefPromptOverride({
    projectDir: projectRoot,
    templatePromptFile: 'templates/template.md',
    projectPromptFile: 'templates/project.md',
    checkConvention: true,
  });
  assert.equal(fromTemplate?.source, 'template');
  assert.equal(fromTemplate?.filePath, 'templates/template.md');

  const fromProject = resolveProjectDebriefPromptOverride({
    projectDir: projectRoot,
    projectPromptFile: 'templates/project.md',
    checkConvention: true,
  });
  assert.equal(fromProject?.source, 'project');
  assert.equal(fromProject?.filePath, 'templates/project.md');

  const fromConvention = resolveProjectDebriefPromptOverride({
    projectDir: projectRoot,
    checkConvention: true,
  });
  assert.equal(fromConvention?.source, 'project');
  assert.equal(fromConvention?.filePath, 'templates/debrief.md');

  rmSync(path.join(projectRoot, 'templates/debrief.md'));
  assert.equal(
    resolveProjectDebriefPromptOverride({ projectDir: projectRoot, checkConvention: true }),
    undefined,
  );
});

test('allows clean-run debrief responses with open friction and workflowCandidates', (t) => {
  const directory = fixture(t);
  writeFileSync(
    path.join(directory, 'SIGNAL.json'),
    JSON.stringify({
      attemptId: 'receipt-clean',
      status: 'complete',
      outcome: 'success',
      timestamp: '2026-01-01T12:04:00.000Z',
      checklistTiming: {
        schemaVersion: 1,
        source: 'CHECKLIST.md',
        events: [
          { stepNumber: 1, label: 'Capture the baseline', checkedAt: '2026-01-01T12:01:00.000Z' },
        ],
      },
    }),
  );
  const request = collectTaskDebrief(directory);
  assert.deepEqual(request.record.requestedObservationIds, []);

  const sealed = completeTaskDebrief(request, {
    requestId: request.requestId,
    answers: [],
    friction: 'Waiting for cold CLI startup took extra time.',
    workflowCandidates: [
      {
        observationIds: [],
        lesson: 'Document the fast checkout-local tsx runner in the worker checklist.',
        instruction: 'Mention node --import tsx for local validation scripts.',
        measure: 'Fewer cold-start timeouts across dev runs.',
      },
    ],
  });
  assert.equal(sealed.outcome.status, 'answered');
  assert.equal(sealed.friction, 'Waiting for cold CLI startup took extra time.');
  assert.equal(sealed.workflowCandidates.length, 1);

  assert.throws(
    () =>
      completeTaskDebrief(request, {
        requestId: request.requestId,
        answers: [],
        workflowCandidates: [
          {
            observationIds: ['a'.repeat(64)],
            lesson: 'Bogus citation.',
            instruction: 'Do not cite nonexistent observations.',
            measure: 'Zero bogus IDs.',
          },
        ],
      }),
    /distinct answered observations/,
  );
});

test('CLI prepare exposes promptMeta for default and --project-dir overrides', async (t) => {
  const directory = fixture(t);
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'debrief-cli-project-'));
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
  mkdirSync(path.join(projectRoot, 'templates'), { recursive: true });
  writeFileSync(path.join(projectRoot, 'templates/custom.md'), 'Custom CLI prompt\n', 'utf8');
  writeFileSync(
    path.join(projectRoot, 'project.json'),
    JSON.stringify({ name: 'cli-test', debrief: { prompt_file: 'templates/custom.md' } }),
    'utf8',
  );

  const capture = async (argv: string[]) => {
    let out = '';
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    try {
      await runTaskDebriefCli(argv);
    } finally {
      process.stdout.write = original;
    }
    return JSON.parse(out) as {
      requestId: string;
      prompt: string;
      promptMeta: { id: string; sha256: string; source?: string; path?: string };
    };
  };

  const defaultOut = await capture(['prepare', directory]);
  assert.equal(defaultOut.promptMeta.sha256, TASK_DEBRIEF_PROMPT.sha256);

  const customOut = await capture(['prepare', directory, '--project-dir', projectRoot]);
  assert.equal(customOut.promptMeta.source, 'project');
  assert.equal(customOut.promptMeta.path, 'templates/custom.md');
  assert.equal(
    customOut.promptMeta.sha256,
    createHash('sha256').update('Custom CLI prompt').digest('hex'),
  );
  assert.ok(customOut.prompt.startsWith('Custom CLI prompt'));

  writeFileSync(
    path.join(projectRoot, 'project.json'),
    JSON.stringify({ name: 'cli-test', debrief: 'invalid' }),
    'utf8',
  );
  await assert.rejects(
    () => runTaskDebriefCli(['prepare', directory, '--project-dir', projectRoot]),
    /debrief must be an object/,
  );
});
