import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { workspaceReviewRoundAdmissionId } from '@farmslot/protocol';

import { recordedReviewRounds } from '../review/recorded-review-rounds.test-support.js';
import { resolveConfiguredExecutionTemplate } from '../tasks/execution-template-catalog.js';

import {
  materializeReviewWorkspaceTask,
  readReviewWorkspaceCompletion,
  readReviewWorkspaceSignal,
} from './task.js';
import {
  checklist,
  withReviewWorkspaceTaskFixture as withFixture,
} from './task-fixture.test-support.js';

const exec = promisify(execFile);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

test('static review freezes the gateway provider extension and verifies its identity', async () => {
  await withFixture(async (f) => {
    await materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps);
    const { piObservabilityVerificationCommand } =
      await import('../runners/runner-observability.js');
    const runtime = path.join(f.task, 'inputs/runner-observability');
    const command = piObservabilityVerificationCommand(runtime);
    await exec('/bin/sh', ['-c', command]);
    const extension = path.join(runtime, 'bin/pi-farmslot-observability.ts');
    await writeFile(extension, '// wrong extension');
    await assert.rejects(exec('/bin/sh', ['-c', command]), /RUNNER_OBSERVABILITY_BUNDLE_MISMATCH/);
  });
});

test('materialization ignores an execution-only pool and preserves frozen guidance and snapshot retries', async () => {
  await withFixture(async (f) => {
    f.run.reviewWorkspace!.support = {
      path: path.join(f.root, 'support'),
      sha256: 'f'.repeat(64),
      sources: [{ kind: 'skill', name: 'team-review', sourceRevision: 'd'.repeat(40) }],
      skills: [
        { name: 'team-review', path: path.join(f.root, 'support/skills/team-review/SKILL.md') },
      ],
      runtime: { name: 'review-tool', path: path.join(f.root, 'support/bin/review-tool') },
      environment: {},
      references: [
        { name: 'mobile', path: '/dev/mobile-ref', headSha: 'c'.repeat(40), dirty: true },
        { name: 'core', path: '/dev/core-ref', missing: true },
        { name: 'unplaced', path: '', missing: true },
      ],
    };
    const first = await materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps);
    const task = await readFile(first.taskFile, 'utf8');
    // The first mark has a deadline of its own: a reviewer that reads the whole
    // diff before marking step 1 is the behaviour run 9382c8f2 showed.
    assert.match(task, /mark' 1 as soon as step 1 is done, before any other work/);
    assert.match(
      task,
      /then mark completed checklist steps with .*mark' N, using the visible 1-based number/,
    );
    assert.match(task, /Child checklist completion marks its parent step/);
    assert.equal((task.match(/complete --mark-last/g) ?? []).length, 1);
    assert.doesNotMatch(
      task,
      /mark no-change|review-checklist\.md|For commands named|Invoke team-review/,
    );
    assert.equal((task.match(/^## Diff scope$/gm) ?? []).length, 1);
    assert.match(task, /inputs\/review-support\.json/);
    assert.doesNotMatch(task, /Tests and code validation belong to CI|Run any domain checklist/);
    assert.match(task, /full problem, evidence and concrete ask/);
    assert.match(task, /gateway derives comments from issues/);
    const exampleBlock = task.match(/## Review result[\s\S]*?```json\n([\s\S]*?)\n```/);
    assert(exampleBlock);
    const example = JSON.parse(exampleBlock[1]);
    assert.deepEqual(Object.keys(example).sort(), ['issues', 'recommendation', 'verdict']);
    assert.doesNotMatch(task, /Read attemptId from SIGNAL|compute reportSha256/);
    assert.equal(example.recommendation, 'REQUEST_CHANGES');
    assert.equal(example.issues.length, 1);
    const contract = JSON.parse(
      await readFile(path.join(f.task, 'inputs/worker-terminal-contract.json'), 'utf8'),
    );
    assert(!contract.commands.complete.artifacts.includes('artifacts/line-comments.json'));
    assert(task.includes('minor requires COMMENT'));
    assert(task.includes('more than 3 nits requires COMMENT'));
    assert(task.includes('out-of-diff notes in the review body'));
    assert.equal(await readFile(path.join(f.task, 'CHECKLIST.md'), 'utf8'), checklist);
    assert.match(await readFile(first.taskFile, 'utf8'), new RegExp(f.subject.headSha));
    assert.deepEqual(
      JSON.parse(await readFile(path.join(f.task, 'inputs/review-support.json'), 'utf8')),
      f.run.reviewWorkspace!.support,
    );
    // A reviewer reads the reference paths in the document, not only in a JSON file,
    // and the bundle carries every file the document names.
    assert.match(task, /### Reference checkouts \(read-only\)/);
    assert.match(task, /active evidence manifest/i);
    assert.match(task, /superseded or retained historical runs/i);
    assert.match(task, new RegExp(`- \`mobile\`: \`/dev/mobile-ref\` at \`${'c'.repeat(40)}\``));
    assert.match(task, /- `core`: not readable from this task/);
    assert.match(task, /- `extension`: not readable from this task/);
    // 'unplaced' is the slot's own checkout: the support binding reads it, the task
    // inputs do not call it a read-only reference.
    assert.doesNotMatch(task, /`unplaced`/);
    // The support binding recorded this tree dirty: its revision does not describe it.
    assert.match(task, /uncommitted changes are present, so cite what you read/);
    assert.deepEqual(
      JSON.parse(await readFile(path.join(f.task, 'inputs/reference-checkouts.json'), 'utf8')),
      {
        schemaVersion: 1,
        references: [
          {
            name: 'mobile',
            path: '/dev/mobile-ref',
            present: true,
            headSha: 'c'.repeat(40),
            dirty: true,
          },
          { name: 'core', path: '/dev/core-ref', present: false },
          // 'extension' is declared read-only but this support binding never read it:
          // it is listed as unreadable, not dropped.
          { name: 'extension', path: '', present: false },
        ],
      },
    );
    assert.equal(
      JSON.parse(await readFile(path.join(f.task, 'inputs/review-subject.json'), 'utf8')).headSha,
      f.subject.headSha,
    );
    assert.equal(
      JSON.parse(await readFile(path.join(f.task, 'inputs/prior-review.json'), 'utf8'))
        .unresolvedFindings[0].description,
      'Earlier finding',
    );
    assert.match(
      await readFile(path.join(f.task, 'inputs/instructions/review-guide.md'), 'utf8'),
      /library revision abcdef/,
    );
    const handoff = JSON.parse(await readFile(path.join(f.task, 'inputs/handoff.json'), 'utf8'));
    assert.equal(handoff.executionTemplate.sha256, digest(checklist));
    assert.equal(handoff.executionTemplate.renderedSha256, digest(checklist));
    await writeFile(
      path.join(f.project.projectTemplatesDir, 'worker/review-pr.md'),
      '# Changed later',
    );
    await writeFile(path.join(f.project.projectFixturesDir, 'review-guide.md'), 'Changed later');
    assert.deepEqual(await materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps), first);
    assert.equal(await readFile(path.join(f.task, 'CHECKLIST.md'), 'utf8'), checklist);
    assert.match(
      await readFile(path.join(f.task, 'inputs/instructions/review-guide.md'), 'utf8'),
      /library revision abcdef/,
    );
    await assert.rejects(
      materializeReviewWorkspaceTask(f.run.id, { ...f.subject, headSha: 'c'.repeat(40) }, f.deps),
      /subject changed/,
    );
    assert.equal(await readReviewWorkspaceCompletion(f.run.id, f.deps), null);
  });
});

// ADR-0073 Amendment 1: a static review's rule pack comes from the project installation,
// is validated before the task exists, and is frozen with its digest in the handoff.
test('a static review freezes its declared rule pack from the project installation', async () => {
  await withFixture(async (f) => {
    const pack = `${JSON.stringify({
      schemaVersion: 1,
      id: 'fixture',
      source: { repository: 'owner/fixture', revision: 'r1' },
      families: [
        {
          id: 'fsr-01',
          title: 'A rule',
          file: 'review-guide.md',
          areas: { paths: { fixture: ['**'] } },
          status: 'active',
          class: 'blocking',
          rules: [{ label: 'A rule', why: 'run 1 failed' }],
        },
      ],
    })}\n`;
    await writeFile(path.join(f.project.projectFixturesDir, 'review-pack.json'), pack);
    f.project.projectJson.static_review = {
      ...f.project.projectJson.static_review,
      rule_pack: { pack: 'review-pack.json', client: 'fixture', level: 'static' },
    };
    await materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps);
    assert.equal(
      await readFile(path.join(f.task, 'inputs/instructions/review-pack.json'), 'utf8'),
      pack,
    );
    const handoff = JSON.parse(await readFile(path.join(f.task, 'inputs/handoff.json'), 'utf8'));
    assert.deepEqual(handoff.reviewRulePack, {
      pack: { path: 'inputs/instructions/review-pack.json', sha256: digest(pack) },
      client: 'fixture',
      level: 'static',
    });
  });
});

test('a static review refuses a rule pack path that is a directory without walking it', async () => {
  await withFixture(async (f) => {
    const directory = path.join(f.project.projectFixturesDir, 'review-pack.json');
    await mkdir(directory);
    // Walking the directory would fail on this dangling link with a different error,
    // so the expected message proves the path was refused before any walk.
    await symlink(path.join(directory, 'missing-target'), path.join(directory, 'dangling'));
    f.project.projectJson.static_review = {
      ...f.project.projectJson.static_review,
      rule_pack: { pack: 'review-pack.json', client: 'fixture', level: 'static' },
    };
    await assert.rejects(
      materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps),
      /Static review rule pack review-pack\.json is not a regular file/,
    );
  });
});

// Root reads a mode-000 file, so the permission case only means something without it.
test(
  'a static review names the read error when its rule pack is unreadable',
  { skip: process.getuid?.() === 0 },
  async () => {
    await withFixture(async (f) => {
      const file = path.join(f.project.projectFixturesDir, 'review-pack.json');
      await writeFile(file, '{}');
      await chmod(file, 0o000);
      f.project.projectJson.static_review = {
        ...f.project.projectJson.static_review,
        rule_pack: { pack: 'review-pack.json', client: 'fixture', level: 'static' },
      };
      try {
        await assert.rejects(
          materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps),
          /Static review rule pack review-pack\.json could not be read: .*EACCES/,
        );
      } finally {
        // Restore read access so the fixture can remove its temporary tree.
        await chmod(file, 0o644);
      }
    });
  },
);

test('a static review refuses a declared rule pack that is missing or invalid', async () => {
  for (const [content, message] of [
    [undefined, /Static review rule pack review-pack\.json is not installed/],
    ['{not json', /Static review rule pack review-pack\.json is not valid JSON/],
    [
      JSON.stringify({ schemaVersion: 2 }),
      /Static review rule pack review-pack\.json is invalid: pack\.schemaVersion must be 1/,
    ],
  ] as const) {
    await withFixture(async (f) => {
      if (content !== undefined)
        await writeFile(path.join(f.project.projectFixturesDir, 'review-pack.json'), content);
      f.project.projectJson.static_review = {
        ...f.project.projectJson.static_review,
        rule_pack: { pack: 'review-pack.json', client: 'fixture', level: 'static' },
      };
      await assert.rejects(materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps), message);
    });
  }
});

test('tmux startup requires a fresh signal belonging to its reviewer attempt', async () => {
  await withFixture(async (f) => {
    f.run.transport = 'tmux';
    await materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps);
    const startedAt = new Date().toISOString();
    const context = {
      id: 'review',
      role: 'review' as const,
      label: 'Review',
      slotId: null,
      runId: f.run.id,
      status: 'launching' as const,
      attemptStartedAt: startedAt,
      promptDeliveryStartedAt: startedAt,
      signalAttemptId: 'accepted-attempt',
    };
    f.run.agentContexts = [context];
    assert.equal(await readReviewWorkspaceSignal(f.run.id, f.deps), null);
    const signal = { status: 'running', timestamp: startedAt, attemptId: 'accepted-attempt' };
    const signalPath = path.join(f.task, 'SIGNAL.json');
    await writeFile(signalPath, JSON.stringify(signal));
    assert.equal((await readReviewWorkspaceSignal(f.run.id, f.deps))?.attemptId, signal.attemptId);
    for (const patch of [
      { attemptId: 'another-attempt' },
      { contextId: 'worker' },
      { timestamp: new Date(Date.parse(startedAt) - 1000).toISOString() },
    ]) {
      await writeFile(signalPath, JSON.stringify({ ...signal, ...patch }));
      await assert.rejects(readReviewWorkspaceSignal(f.run.id, f.deps), /accepted worker attempt/);
    }
  });
});

test('the copied shared marker works offline; completion rejects wrong SHA, stale attempts and missing required evidence', async () => {
  await withFixture(async (f) => {
    await materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps);
    const startedAt = new Date().toISOString();
    f.run.agentContexts = [
      {
        id: 'review',
        role: 'review',
        label: 'Review',
        slotId: null,
        runId: f.run.id,
        status: 'working',
        nativeSession: {
          sessionId: 'session',
          leaseId: 'lease',
          commandId: 'command',
          ownerPrincipalId: 'fixture-owner',
          executionNodeId: 'local',
          generation: 'generation',
          acceptedAt: startedAt,
          launchRequestedAt: startedAt,
        },
      },
    ];
    const mark = async (...args: string[]) =>
      exec(path.join(f.task, 'mark'), args, {
        cwd: f.task,
        env: { ...process.env, FARMSLOT_MARK_CMD: '' },
        maxBuffer: 256 * 1024,
      });
    await mark('start');
    const started = JSON.parse(await readFile(path.join(f.task, 'SIGNAL.json'), 'utf8'));
    f.run.agentContexts[0].signalAttemptId = started.attemptId;
    assert.equal(await readReviewWorkspaceCompletion(f.run.id, f.deps), null);
    const report = `VERDICT: APPROVE\nCOMMIT: ${f.subject.headSha}\nNo findings.\n`;
    const result = {
      verdict: 'pass',
      recommendation: 'APPROVE',
      issues: [],
    };
    await writeFile(path.join(f.task, 'artifacts/review.md'), report);
    await writeFile(path.join(f.task, 'artifacts/review-result.json'), JSON.stringify(result));
    await writeFile(path.join(f.task, 'artifacts/line-comments.json'), '{"comments":[]}');
    await writeFile(
      path.join(f.task, 'artifacts/learnings.md'),
      '- No reusable learning from this fixture.\n',
    );
    await mark('1');
    // A review row is refused within 3s of the previous one: age the receipt instead of waiting.
    const signalPath = path.join(f.task, 'SIGNAL.json');
    const ledger = JSON.parse(await readFile(signalPath, 'utf8'));
    for (const event of ledger.checklistTiming.events)
      event.checkedAt = new Date(Date.parse(event.checkedAt) - 10_000).toISOString();
    await writeFile(signalPath, JSON.stringify(ledger));
    await mark('complete', '--mark-last');
    const completion = await readReviewWorkspaceCompletion(f.run.id, f.deps);
    assert.equal(completion?.result?.recommendation, 'APPROVE');
    assert.equal(completion?.result?.reviewSnapshot?.headSha, f.subject.headSha);
    const retainedResult = async () =>
      JSON.parse(
        await readFile(
          path.join(f.deps.snapshotRoot(), f.run.id, 'view/artifacts/review-result.json'),
          'utf8',
        ),
      );
    assert.deepEqual(await retainedResult(), {
      ...result,
      schemaVersion: 1,
      runId: f.run.id,
      workspaceId: f.run.reviewWorkspace!.workspaceId,
      headSha: f.subject.headSha,
      baseSha: f.subject.baseSha,
      attemptId: started.attemptId,
      reportSha256: digest(report),
    });
    assert.equal(
      await readFile(
        path.join(f.deps.snapshotRoot(), f.run.id, 'view/artifacts/review.md'),
        'utf8',
      ),
      report,
    );
    assert(completion?.result?.artifactManifest?.some((entry) => entry.path.endsWith('review.md')));
    for (const file of ['CHECKLIST.md', 'SIGNAL.json']) {
      assert.equal(
        await readFile(path.join(f.deps.snapshotRoot(), f.run.id, 'view', file), 'utf8'),
        await readFile(path.join(f.task, file), 'utf8'),
      );
    }
    await writeFile(
      path.join(f.task, 'artifacts/review-result.json'),
      JSON.stringify({ ...result, reportSha256: 'wrong-digest' }),
    );
    assert.equal(
      (await readReviewWorkspaceCompletion(f.run.id, f.deps))?.result?.recommendation,
      'APPROVE',
    );
    assert.equal((await retainedResult()).reportSha256, digest(report));
    await writeFile(
      path.join(f.task, 'artifacts/review-result.json'),
      JSON.stringify({ ...result, verdict: 'issues', issues: [] }),
    );
    await assert.rejects(readReviewWorkspaceCompletion(f.run.id, f.deps), {
      code: 'REVIEW_OUTPUT_INVALID',
    });
    await writeFile(
      path.join(f.task, 'artifacts/review-result.json'),
      JSON.stringify({
        ...result,
        runId: 'copied-run',
        workspaceId: '1e4edc546224c47c2b1a66351e33a6a9fbfda556d244f1493b030907a7e8b85f',
        headSha: 'c'.repeat(40),
        baseSha: 'd'.repeat(40),
        attemptId: 'older-attempt',
      }),
    );
    await readReviewWorkspaceCompletion(f.run.id, f.deps);
    const bound = await retainedResult();
    assert.equal(bound.runId, f.run.id);
    assert.equal(bound.workspaceId, f.run.reviewWorkspace!.workspaceId);
    assert.equal(bound.headSha, f.subject.headSha);
    assert.equal(bound.baseSha, f.subject.baseSha);
    assert.equal(bound.attemptId, started.attemptId);
    f.run.agentContexts[0].signalAttemptId = 'another-worker-attempt';
    await assert.rejects(
      readReviewWorkspaceCompletion(f.run.id, f.deps),
      /accepted worker attempt/,
    );
    f.run.agentContexts[0].signalAttemptId = started.attemptId;
    await writeFile(path.join(f.task, 'artifacts/review-result.json'), JSON.stringify(result));
    const findingsReport = report.replace('APPROVE', 'REQUEST_CHANGES');
    const finding = {
      file: 'src/file.ts',
      line: 1,
      description: 'Missing guard',
      severity: 'major',
    };
    const findingsResult = {
      ...result,
      verdict: 'issues',
      recommendation: 'REQUEST_CHANGES',
      issues: [finding],
      reportSha256: digest(findingsReport),
    };
    await writeFile(path.join(f.task, 'artifacts/review.md'), findingsReport);
    await writeFile(
      path.join(f.task, 'artifacts/review-result.json'),
      JSON.stringify(findingsResult),
    );
    await writeFile(
      path.join(f.task, 'artifacts/line-comments.json'),
      JSON.stringify({
        comments: [
          {
            path: finding.file,
            line: finding.line,
            body: 'A richer paraphrase of this finding.',
            severity: finding.severity,
          },
        ],
      }),
    );
    const bodyFallback = await readReviewWorkspaceCompletion(f.run.id, f.deps);
    assert.deepEqual(bodyFallback?.result?.lineComments, [
      {
        path: finding.file,
        line: finding.line,
        body: finding.description,
        severity: finding.severity,
      },
    ]);
    await writeFile(
      path.join(f.task, 'artifacts/line-comments.json'),
      JSON.stringify({
        comments: [
          {
            path: finding.file,
            line: finding.line,
            body: finding.description,
            severity: finding.severity,
          },
        ],
      }),
    );
    assert.equal(
      (await readReviewWorkspaceCompletion(f.run.id, f.deps))?.result?.recommendation,
      'REQUEST_CHANGES',
    );
    const formattedReport = `# Review\n**VERDICT: REQUEST_CHANGES**\n- **COMMIT (head):** \`${f.subject.headSha}\`\n`;
    await writeFile(path.join(f.task, 'artifacts/review.md'), formattedReport);
    await writeFile(
      path.join(f.task, 'artifacts/review-result.json'),
      JSON.stringify({ ...findingsResult, reportSha256: digest(formattedReport) }),
    );
    // A failed validation can clean up the checkout before archiving completion.
    // Recover from the original task bytes, preserving source and attempt identity.
    f.run.reviewWorkspace!.cleanedAt = new Date().toISOString();
    const view = path.join(f.deps.snapshotRoot(), f.run.id, 'view');
    await rm(path.join(view, 'SIGNAL.json'));
    await rm(path.join(view, 'artifacts'), { recursive: true });
    const recovered = await readReviewWorkspaceCompletion(f.run.id, f.deps);
    assert.equal(recovered?.result?.reviewMd, formattedReport);
    assert.equal(await readFile(path.join(view, 'artifacts/review.md'), 'utf8'), formattedReport);
    assert.equal(recovered?.signal.attemptId, started.attemptId);
    delete f.run.reviewWorkspace!.cleanedAt;
    const bodyOnlyFinding = {
      file: 'PR description',
      description: 'Remove the unsupported coverage claim from the PR description.',
      severity: 'nit',
    };
    const paraphrasedReport = report.replace('No findings.', 'Tighten the PR summary.');
    await writeFile(path.join(f.task, 'artifacts/review.md'), paraphrasedReport);
    await writeFile(
      path.join(f.task, 'artifacts/review-result.json'),
      JSON.stringify({
        ...result,
        issues: [bodyOnlyFinding],
        reportSha256: digest(paraphrasedReport),
      }),
    );
    await writeFile(path.join(f.task, 'artifacts/line-comments.json'), '{"comments":[]}');
    const composed = await readReviewWorkspaceCompletion(f.run.id, f.deps);
    assert.equal(composed?.result?.recommendation, 'APPROVE');
    assert(composed?.result?.reviewMd.includes(paraphrasedReport.trim()));
    assert(composed?.result?.reviewMd.includes(bodyOnlyFinding.description));
    assert.deepEqual(composed?.result?.lineComments, []);
    assert.equal(await readFile(path.join(view, 'artifacts/review.md'), 'utf8'), paraphrasedReport);
    const minorReport = report.replace('APPROVE', 'COMMENT');
    const minor = { ...bodyOnlyFinding, severity: 'minor' };
    await writeFile(path.join(f.task, 'artifacts/review.md'), minorReport);
    await writeFile(
      path.join(f.task, 'artifacts/review-result.json'),
      JSON.stringify({
        ...result,
        verdict: 'issues',
        recommendation: 'COMMENT',
        issues: [minor],
        reportSha256: digest(minorReport),
      }),
    );
    assert.equal(
      (await readReviewWorkspaceCompletion(f.run.id, f.deps))?.result?.recommendation,
      'COMMENT',
    );
    Object.assign(
      f.run,
      recordedReviewRounds(['earlier-1', 'earlier-2', workspaceReviewRoundAdmissionId(f.run)]),
    );
    const advisory = await readReviewWorkspaceCompletion(f.run.id, f.deps);
    assert.equal(advisory?.result?.recommendation, 'APPROVE');
    assert(advisory?.result?.reviewMd.includes(minor.description));
    delete f.run.reviewRoundAdmissions;
    delete f.run.reviewRoundSettlements;

    await writeFile(path.join(f.task, 'artifacts/review.md'), report);
    await writeFile(
      path.join(f.task, 'artifacts/review-result.json'),
      JSON.stringify({ ...findingsResult, reportSha256: digest(report) }),
    );
    await assert.rejects(readReviewWorkspaceCompletion(f.run.id, f.deps), /Markdown verdict/);
    await writeFile(path.join(f.task, 'artifacts/review-result.json'), JSON.stringify(result));
    await writeFile(path.join(f.task, 'artifacts/line-comments.json'), '{"comments":[]}');
    await rm(path.join(f.task, 'artifacts/learnings.md'));
    await assert.rejects(readReviewWorkspaceCompletion(f.run.id, f.deps), /required/);
    await writeFile(path.join(f.task, 'CHECKLIST.md'), '- [x] A substituted shorter checklist.\n');
    await assert.rejects(readReviewWorkspaceCompletion(f.run.id, f.deps), /checklist/);
  });
});

test('a blocked marker retains its reason only for the accepted reviewer attempt', async () => {
  await withFixture(async (f) => {
    await materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps);
    const acceptedAt = new Date(Date.now() - 1000).toISOString();
    f.run.agentContexts = [
      {
        id: 'review',
        role: 'review',
        label: 'Review',
        slotId: null,
        runId: f.run.id,
        status: 'working',
        nativeSession: {
          sessionId: 'session',
          leaseId: 'lease',
          commandId: 'command',
          ownerPrincipalId: 'fixture-owner',
          executionNodeId: 'local',
          generation: 'generation',
          acceptedAt,
          launchRequestedAt: acceptedAt,
        },
      },
    ];
    const mark = (...args: string[]) =>
      exec(path.join(f.task, 'mark'), args, {
        cwd: f.task,
        env: { ...process.env, FARMSLOT_MARK_CMD: '' },
      });
    await mark('start');
    const started = JSON.parse(await readFile(path.join(f.task, 'SIGNAL.json'), 'utf8'));
    f.run.agentContexts[0].signalAttemptId = started.attemptId;
    await mark('blocked', '--reason', 'Required review input is unavailable');
    const completion = await readReviewWorkspaceCompletion(f.run.id, f.deps);
    assert.equal(completion?.signal.status, 'blocked');
    assert.equal(completion?.signal.reason, 'Required review input is unavailable');
    assert.equal(completion?.result, null);
    const retainedSignal = JSON.parse(
      await readFile(path.join(f.deps.snapshotRoot(), f.run.id, 'view/SIGNAL.json'), 'utf8'),
    );
    assert.equal(retainedSignal.reason, 'Required review input is unavailable');
    f.run.agentContexts[0].signalAttemptId = 'another-attempt';
    await assert.rejects(
      readReviewWorkspaceCompletion(f.run.id, f.deps),
      /accepted worker attempt/,
    );
  });
});

test('retained task reads ignore closeout receipts while preserving immutable source identity', async () => {
  await withFixture(async (f) => {
    await materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps);
    assert.equal(await readReviewWorkspaceSignal(f.run.id, f.deps), null);
    assert.equal(await readReviewWorkspaceCompletion(f.run.id, f.deps), null);
    f.run.reviewWorkspace!.executionStoppedAt = new Date().toISOString();
    f.run.reviewWorkspace!.retainedAt = new Date().toISOString();
    f.run.reviewWorkspace!.retainedUntil = new Date(Date.now() + 86400000).toISOString();
    f.run.reviewWorkspace!.retirement = {
      id: 'retirement',
      startedAt: new Date().toISOString(),
      pr: { host: 'github.com', repo: 'example/project', number: 1 },
    };
    assert.equal(await readReviewWorkspaceSignal(f.run.id, f.deps), null);
    assert.equal(await readReviewWorkspaceCompletion(f.run.id, f.deps), null);
    f.run.reviewWorkspace!.workspaceId = 'different-workspace';
    await assert.rejects(readReviewWorkspaceSignal(f.run.id, f.deps), /identity/);
  });
});

test('a re-review writes its task from the current template, not one frozen before a catalog change', async () => {
  await withFixture(async (f) => {
    // The parent froze the catalog as it was; the template library moved on before the re-review.
    await writeFile(
      path.join(f.project.projectTemplatesDir!, 'worker/review-pr.md'),
      `${checklist}- [ ] New step.\n`,
    );
    await assert.rejects(
      materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps),
      /changed after catalog resolution/,
    );
    const current = await resolveConfiguredExecutionTemplate(f.project, {
      flow: 'review-pr',
      platform: 'web',
      runMode: 'autonomous',
    });
    assert.notEqual(current.reference.sha256, f.run.executionTemplate!.sha256);
    f.run.executionTemplate = current.reference;
    const task = await materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps);
    assert.ok(task.taskFile);
  });
});
