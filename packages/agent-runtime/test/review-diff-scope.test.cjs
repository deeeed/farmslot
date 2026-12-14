'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { renderApprovalPolicy } = require('@farmslot/protocol/review-approval-policy.cjs');
const {
  REVIEW_DIFF_SCOPE_RULE,
  publishedWordingViolations,
  diffScopeCandidates,
  buildDiffScopePacket,
  gitDiffScopeFiles,
} = require('../scripts/review-diff-scope.cjs');

test('sensitive paths are candidates, while product hooks and required tests stay unclassified', () => {
  const paths = [
    '.github/workflows/check.yml',
    'AGENTS.md',
    'web/CLAUDE.local.md',
    '.claude/hooks/check.sh',
    '.cursor/rules/scope.mdc',
    'package.json',
    'yarn.lock',
    'web/tsconfig.json',
    'vite.config.ts',
  ];
  assert.deepEqual(new Set(diffScopeCandidates(paths).map(({ file }) => file)), new Set(paths));
  assert.deepEqual(
    diffScopeCandidates(['src/hooks/useOrders.ts', 'src/order.test.ts', 'README.md']),
    [],
  );
});

test('suppression baselines stay in the inventory without a tooling flag', () => {
  const files = [
    'oxlint-suppressions.json',
    'web/eslint-suppressions.json',
    'tsc-suppressions.json',
    'tools/knip-baseline.json',
    'web/eslint.config.suppressions.json',
    'tsconfig-suppressions.json',
  ];
  assert.deepEqual(diffScopeCandidates(files), []);
  const packet = buildDiffScopePacket(files);
  assert.ok(packet.includes(JSON.stringify([...files].sort())));
  assert.match(packet, /only remove entries or strictly decrease individual counts/);
  assert.match(packet, /new suppressions, increased counts or wider disables/);
  assert.deepEqual(
    diffScopeCandidates([
      '.github/tsconfig-suppressions.json',
      'tsconfig.build.json',
      'eslint.config.js',
    ]),
    [
      { file: '.github/tsconfig-suppressions.json', category: 'CI/workflow' },
      { file: 'tsconfig.build.json', category: 'build/tooling configuration' },
      { file: 'eslint.config.js', category: 'build/tooling configuration' },
    ],
  );
});

test('documented release upgrades get compatibility review without excusing unrelated changes', () => {
  const packet = buildDiffScopePacket(['web/package.json', 'pnpm-lock.yaml']);
  assert.match(packet, /never a scope BLOCKER/);
  assert.match(packet, /PR description or commit history explicitly documents/);
  assert.match(packet, /published release/);
  assert.match(packet, /replacing a temporary patch/);
  assert.match(packet, /compatibility and correctness/);
  assert.match(packet, /at most a minor/);
  assert.match(
    packet,
    /Unrelated third-party additions and unexplained lockfile churn remain scope blockers/,
  );
  assert.match(packet, /"file":"web\/package.json","category":"dependency\/lockfile"/);
  assert.match(packet, /"file":"pnpm-lock.yaml","category":"dependency\/lockfile"/);
});

test('scope packet lists every file without granting an exception or treating an unreadable diff as clean', () => {
  const packet = buildDiffScopePacket(['src/order.ts', 'AGENTS.md', 'AGENTS.md']);
  assert.ok(packet.startsWith(REVIEW_DIFF_SCOPE_RULE));
  assert.ok(packet.includes('["AGENTS.md","src/order.ts"]'));
  assert.ok(packet.includes('"category":"agent/editor configuration"'));
  assert.ok(packet.includes('Any scope BLOCKER requires REQUEST_CHANGES, never APPROVE'));
  assert.ok(packet.includes('Warm reviews keep correctness checks on their saved delta'));
  assert.ok(buildDiffScopePacket([], 'missing base').includes('Scope unverified: missing base'));
  assert.match(
    buildDiffScopePacket(['src/order.ts'], undefined, { maxNits: 0 }),
    /more than 0 nits requires COMMENT/,
  );
});

test('scope rule and packet footer flag silent behavioral changes beyond the ticket root cause as blockers', () => {
  const blockerHeading =
    "BLOCKER when the scope ticket does not cover the change and the PR title or description does not state it as the PR's purpose (a silent change):";
  const expectedBullet =
    "- Behavioral or production-code changes beyond the ticket's root cause (extra features, unsolicited edits to neighboring components or callers, or speculative fixes for unrelated paths not required by the ticket's acceptance criteria).";
  const expectedFooter =
    "The path scan cannot detect changes beyond the ticket's root cause, unrelated refactors, formatting churn or single-caller abstractions. Review the diff for those as well.";

  const blockerIndex = REVIEW_DIFF_SCOPE_RULE.indexOf(blockerHeading);
  const bulletIndex = REVIEW_DIFF_SCOPE_RULE.indexOf(expectedBullet);
  const questionIndex = REVIEW_DIFF_SCOPE_RULE.indexOf('QUESTION, not a blocker');
  assert.ok(blockerIndex >= 0);
  assert.ok(bulletIndex > blockerIndex && bulletIndex < questionIndex);

  const packet = buildDiffScopePacket(['src/order.ts']);
  assert.ok(packet.includes(expectedBullet));
  assert.ok(packet.includes(expectedFooter));
});

test('a follow-up-only ticket with a dependency-upgrade PR asks for the ticket, while a silent dependency change stays a blocker', () => {
  // Generic fixture: "chore: upgrade example-lib to 29.0.0" changes package.json and yarn.lock,
  // and its body names one ticket only as "Follow-up: ABC-7 tracks the docs migration".
  const packet = buildDiffScopePacket(['package.json', 'yarn.lock']);
  assert.deepEqual(
    diffScopeCandidates(['package.json', 'yarn.lock']).map(({ category }) => category),
    ['dependency/lockfile', 'dependency/lockfile'],
  );
  assert.match(
    packet,
    /A ticket the PR marks as follow-up, related or tracking other work is never the scope ticket\./,
  );
  assert.match(
    packet,
    /use the dispatch ticket, then the ticket the PR closes or fixes, then tickets listed as Refs, then other linked tickets/,
  );
  // Stated purpose: a minor question, not a blocker.
  assert.match(
    packet,
    /QUESTION, not a blocker: when the scope ticket does not cover one of these changes but the PR title or description states it as the PR's purpose, report a minor finding that asks "Link the ticket that covers <change>\."/,
  );
  // Silent change with an unrelated ticket: still a blocker that blocks approval.
  assert.match(packet, /^- dependency\/lockfile\.$/m);
  assert.match(packet, /a silent sensitive change is still a blocker/);
  assert.match(packet, /Any scope BLOCKER requires REQUEST_CHANGES, never APPROVE/);
});

test('missing or ambiguous scope is a plain "Scope unverified" ask, never a blocker by itself', () => {
  assert.match(
    REVIEW_DIFF_SCOPE_RULE,
    /when no scope ticket was found, or several could apply and none is preferred, report a minor finding that says "Scope unverified" and asks for the ticket link\. Scope unverified is never a blocker by itself/,
  );
  const packet = buildDiffScopePacket([], 'fatal: bad revision');
  assert.ok(packet.includes('Scope unverified: fatal: bad revision'));
  assert.ok(!packet.includes('UNVERIFIED'));
});

test('published wording: findings name the ticket, and the rendered rule and report template carry no process jargon', () => {
  assert.match(
    REVIEW_DIFF_SCOPE_RULE,
    /Name the ticket key, say what it covers and which files fall outside it/,
  );
  assert.match(
    REVIEW_DIFF_SCOPE_RULE,
    /`File \| Ticket AC or required test \| Scope note or finding`/,
  );
  const rendered = [
    REVIEW_DIFF_SCOPE_RULE,
    renderApprovalPolicy(),
    buildDiffScopePacket(['package.json', 'src/order.ts']),
  ].join('\n');
  assert.deepEqual(publishedWordingViolations(rendered), []);
  // The lint catches each banned term outside the line that names them.
  assert.deepEqual(
    publishedWordingViolations(
      'Per the frozen ticket the task requires authorization.\nTrigger: package.json',
    ).map((term) => term.toLowerCase()),
    ['frozen', 'the task', 'authorization', 'trigger:'],
  );
});

test('whole-contribution inventory uses the publication merge base and includes deleted rename paths', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'diff-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(root, 'AGENTS.md'), 'Original instructions');
  git('add', '.');
  git('commit', '-qm', 'fixture base');
  const base = git('rev-parse', 'HEAD');
  git('mv', 'AGENTS.md', 'notes.md');
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'order.ts'), 'export const order = 1;');
  git('add', '.');
  git('commit', '-qm', 'fixture change');
  const files = gitDiffScopeFiles(root, base, 'HEAD');
  assert.deepEqual(files, ['AGENTS.md', 'notes.md', 'src/order.ts']);
  assert.equal(diffScopeCandidates(files)[0].file, 'AGENTS.md');
  assert.throws(() => gitDiffScopeFiles(root, 'missing-base', 'HEAD'));
});
