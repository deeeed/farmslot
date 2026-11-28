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

import { canonicalRecipeJson } from '@farmslot/protocol';

import {
  collectTaskDebrief,
  completeTaskDebrief,
  normalizeLegacyDefaultDebriefPrompt,
  readTaskDebrief,
  renderTaskDebrief,
  resolveProjectDebriefPromptOverride,
  resolveTaskDebriefPrompt,
  runTaskDebriefCli,
  TASK_DEBRIEF_PROMPT,
  TASK_DEBRIEF_RESPONSE_CONTRACT,
  toFrozenTaskDebriefPrompt,
  validateTaskDebrief,
  writeTaskDebrief,
} from '../src/index.js';

/** Pre-extraction SHA-256 of the hardcoded INSTRUCTIONS array from commit 71f6f7183f882b6c. */
const LEGACY_TASK_DEBRIEF_V1_SHA256 =
  '585863fee99b33ccbc0e099a2c9d2e294997ebf67768363d11f6dc3321eb8df8';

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

test('loads default debrief prompt from templates/debrief-default.md with pinned legacy digest', () => {
  const templatePath = fileURLToPath(new URL('../templates/debrief-default.md', import.meta.url));
  const diskText = normalizeLegacyDefaultDebriefPrompt(readFileSync(templatePath, 'utf8'));
  const diskSha = createHash('sha256').update(diskText).digest('hex');
  assert.equal(TASK_DEBRIEF_PROMPT.id, 'task-debrief-v1');
  assert.equal(TASK_DEBRIEF_PROMPT.sha256, LEGACY_TASK_DEBRIEF_V1_SHA256);
  assert.equal(diskSha, LEGACY_TASK_DEBRIEF_V1_SHA256);
  const resolved = resolveTaskDebriefPrompt();
  assert.equal(resolved.text, diskText);
  assert.equal(resolved.sha256, LEGACY_TASK_DEBRIEF_V1_SHA256);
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
  // Include CRLF and trailing newline to prove exact file-byte identity is preserved in prompt.sha256.
  const customRawBytes = '# Custom Project Debrief\r\nInspect every observation carefully.\r\n';
  mkdirSync(path.join(projectRoot, 'templates'), { recursive: true });
  writeFileSync(path.join(projectRoot, customRel), customRawBytes, 'utf8');
  writeFileSync(path.join(outsideDir, 'secret.md'), '# Secret\n', 'utf8');
  symlinkSync(path.join(outsideDir, 'secret.md'), path.join(projectRoot, 'templates/link.md'));
  writeFileSync(path.join(projectRoot, 'templates/empty.md'), '   \n', 'utf8');
  writeFileSync(path.join(projectRoot, 'templates/not-md.txt'), 'plain text\n', 'utf8');

  const override = { filePath: customRel, rootDir: projectRoot, source: 'project' as const };
  const request = collectTaskDebrief(directory, { prompt: override });
  const expectedSha = createHash('sha256').update(customRawBytes).digest('hex');
  assert.equal(request.record.prompt.id, 'task-debrief-v1');
  assert.equal(request.record.prompt.sha256, expectedSha);
  assert.equal(request.record.prompt.source, 'project');
  assert.equal(request.record.prompt.path, customRel);
  assert.ok(request.prompt.startsWith(customRawBytes));
  assert.ok(request.prompt.includes(TASK_DEBRIEF_RESPONSE_CONTRACT));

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

  // Without a resolved request or explicit record-integrity opt-in, validateTaskDebrief falls back to the default prompt.
  assert.throws(() => validateTaskDebrief(record), /Invalid debrief observation or request/);
  assert.deepEqual(validateTaskDebrief(record, request), record);
  assert.deepEqual(
    validateTaskDebrief(record, undefined, { allowUnboundCustomPrompt: true }),
    record,
  );
  // Even in explicit record-integrity mode, a non-.md custom prompt.path or a default prompt carrying a path is rejected.
  const { recordDigest: _customDigest, ...customBody } = record;
  const nonMdCustomBody = {
    ...customBody,
    prompt: { ...record.prompt, path: 'templates/debrief.txt' },
  };
  const nonMdCustomDigest = createHash('sha256')
    .update(canonicalRecipeJson(nonMdCustomBody))
    .digest('hex');
  assert.throws(
    () =>
      validateTaskDebrief({ ...nonMdCustomBody, recordDigest: nonMdCustomDigest }, undefined, {
        allowUnboundCustomPrompt: true,
      }),
    /Invalid debrief observation or request identity/,
  );
  const defaultWithPathBody = {
    ...customBody,
    prompt: {
      id: record.prompt.id,
      sha256: record.prompt.sha256,
      source: 'default' as const,
      path: customRel,
    },
  };
  const defaultWithPathDigest = createHash('sha256')
    .update(canonicalRecipeJson(defaultWithPathBody))
    .digest('hex');
  assert.throws(
    () =>
      validateTaskDebrief(
        { ...defaultWithPathBody, recordDigest: defaultWithPathDigest },
        undefined,
        { allowUnboundCustomPrompt: true },
      ),
    /Invalid debrief observation or request identity/,
  );

  writeTaskDebrief(directory, record, undefined, request);
  assert.deepEqual(readTaskDebrief(directory), record);
  assert.deepEqual(readTaskDebrief(directory, { prompt: override }), record);
  assert.match(renderTaskDebrief(record), /Worker \(explained\)/);

  // Bound validation against default prompt must reject mismatched prompt SHA-256.
  assert.throws(() => readTaskDebrief(directory, {}), /Invalid debrief observation or request/);

  // Tampering a default record's prompt.sha256 WITH resealed debriefId and recordDigest isolates prompt validation.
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
  const { recordDigest: _ignoredDigest, ...defaultBody } = defaultRecord;
  const tamperedDebriefId = createHash('sha256')
    .update(
      canonicalRecipeJson([
        defaultRecord.identity.acceptedResultFingerprint,
        defaultRecord.collection.observationDigest,
        expectedSha,
      ]),
    )
    .digest('hex');
  const resealedTamperedBody = {
    ...defaultBody,
    debriefId: tamperedDebriefId,
    prompt: { id: 'task-debrief-v1', sha256: expectedSha },
  };
  const resealedTamperedDigest = createHash('sha256')
    .update(canonicalRecipeJson(resealedTamperedBody))
    .digest('hex');
  assert.throws(
    () => validateTaskDebrief({ ...resealedTamperedBody, recordDigest: resealedTamperedDigest }),
    /Invalid debrief observation or request identity/,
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

test('preserves UTF-8 BOM bytes in frozen custom debrief prompt digest after source deletion', (t) => {
  const directory = fixture(t);
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'debrief-bom-project-'));
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
  mkdirSync(path.join(projectRoot, 'templates'), { recursive: true });
  const bomRel = 'templates/debrief-bom.md';
  const bomAbs = path.join(projectRoot, bomRel);
  const bomBytes = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('# BOM Debrief\r\nVerify exact UTF-8 BOM byte retention.\r\n', 'utf8'),
  ]);
  writeFileSync(bomAbs, bomBytes);
  const expectedSha = createHash('sha256').update(bomBytes).digest('hex');

  const request = collectTaskDebrief(directory, {
    prompt: { filePath: bomRel, rootDir: projectRoot, source: 'project' },
  });
  assert.equal(request.record.prompt.sha256, expectedSha);
  const frozen = toFrozenTaskDebriefPrompt(request.resolvedPrompt);
  assert.ok(frozen);
  assert.equal(frozen.sha256, expectedSha);

  // Removing the live source file must not break frozen prompt resolution or digest verification.
  rmSync(bomAbs);
  const rehydrated = resolveTaskDebriefPrompt({ frozen });
  assert.equal(rehydrated.sha256, expectedSha);
  assert.equal(rehydrated.text.charCodeAt(0), 0xfeff);
  const rehydratedRequest = collectTaskDebrief(directory, { prompt: { frozen } });
  assert.equal(rehydratedRequest.requestId, request.requestId);
  assert.equal(rehydratedRequest.record.prompt.sha256, expectedSha);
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
    createHash('sha256').update('Custom CLI prompt\n').digest('hex'),
  );
  assert.ok(customOut.prompt.startsWith('Custom CLI prompt\n'));
  assert.ok(customOut.prompt.includes(TASK_DEBRIEF_RESPONSE_CONTRACT));

  // validate refuses --prompt-file or --project-dir without --bound, and rejects flag-like values.
  await assert.rejects(
    () => runTaskDebriefCli(['validate', directory, '--project-dir', projectRoot]),
    /requires --bound/,
  );
  await assert.rejects(
    () =>
      runTaskDebriefCli([
        'validate',
        directory,
        '--prompt-file',
        path.join(projectRoot, 'templates/custom.md'),
      ]),
    /requires --bound/,
  );
  await assert.rejects(
    () => runTaskDebriefCli(['validate', directory, '--prompt-file', '--bound']),
    /handoff debrief/,
  );
  // validate --bound fails closed on missing or mismatched --prompt-file.
  const customReq = collectTaskDebrief(directory, {
    prompt: { filePath: 'templates/custom.md', rootDir: projectRoot, source: 'project' },
  });
  const sealedCustom = completeTaskDebrief(customReq, {
    requestId: customReq.requestId,
    answers: [
      {
        observationId: customReq.record.observations[0]!.id,
        disposition: 'explained',
        explanation: 'Bound CLI validate check.',
      },
    ],
    workflowCandidates: [],
  });
  writeTaskDebrief(directory, sealedCustom, undefined, customReq);
  writeFileSync(path.join(projectRoot, 'templates/other.md'), 'Different prompt\n', 'utf8');
  await assert.rejects(
    () =>
      runTaskDebriefCli([
        'validate',
        directory,
        '--bound',
        '--project-dir',
        projectRoot,
        '--prompt-file',
        'templates/other.md',
      ]),
    /Invalid debrief observation or request/,
  );
  await assert.rejects(
    () =>
      runTaskDebriefCli([
        'validate',
        directory,
        '--bound',
        '--project-dir',
        projectRoot,
        '--prompt-file',
        'templates/missing.md',
      ]),
    /ENOENT/,
  );

  // CLI uses the canonical project debrief config decoder, rejecting invalid ask_on_clean and unknown keys.
  for (const [debrief, pattern] of [
    ['invalid', /debrief must be an object/],
    [{ ask_on_clean: 'yes' }, /debrief\.ask_on_clean must be a boolean/],
    [{ extra: true }, /unknown debrief key/],
  ] as const) {
    writeFileSync(
      path.join(projectRoot, 'project.json'),
      JSON.stringify({ name: 'cli-test', debrief }),
      'utf8',
    );
    await assert.rejects(
      () => runTaskDebriefCli(['prepare', directory, '--project-dir', projectRoot]),
      pattern,
    );
  }
});
