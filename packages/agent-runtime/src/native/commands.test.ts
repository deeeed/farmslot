import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import {
  applySessionCommandsUpdate,
  bundledSkillInstructions,
  discoverAdapterSkills,
  discoverWorkspaceSkillCommands,
  extractAcpCommands,
  extractClaudeCommands,
  extractPiCommands,
  formatClaudeCompactionNotice,
  mergeAdvertisedCommands,
  parseSkillFrontmatter,
  resolveBundledSkill,
} from './commands.js';
import { NativeSessionManager } from './manager.js';

async function writeSkill(root: string, dirName: string, markdown: string): Promise<void> {
  const dir = join(root, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), markdown, 'utf8');
}

test('parseSkillFrontmatter reads inline, quoted, and folded YAML fields', () => {
  const parsed = parseSkillFrontmatter(
    [
      '---',
      'name: "codex-review"',
      'description: >',
      '  Independent second-model code review',
      '  against dirty changes.',
      'argument-hint: "[branch]"',
      '---',
      '# Body',
    ].join('\n'),
  );
  assert.deepEqual(parsed, {
    name: 'codex-review',
    description: 'Independent second-model code review against dirty changes.',
    argumentHint: '[branch]',
  });
});

test('discoverWorkspaceSkillCommands scans workspace and user skill roots with workspace precedence', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'farmslot-skills-disc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');

  await writeSkill(
    join(cwd, '.agents', 'skills'),
    'brainstorm',
    '---\nname: brainstorm\ndescription: Workspace brainstorm skill\n---\n',
  );
  await writeSkill(
    join(cwd, '.claude', 'skills'),
    'claude-only',
    '---\ndescription: Workspace Claude skill without explicit name\n---\n',
  );
  await writeSkill(
    join(home, '.agents', 'skills'),
    'brainstorm',
    '---\nname: brainstorm\ndescription: User home duplicate that should lose\n---\n',
  );
  await writeSkill(
    join(home, '.claude', 'skills'),
    'user-skill',
    '---\nname: user:deploy\ndescription: User home deploy helper\nargument-hint: "<env>"\n---\n',
  );
  const externalDir = join(root, 'linked-skill');
  await mkdir(externalDir, { recursive: true });
  await writeFile(
    join(externalDir, 'SKILL.md'),
    '---\nname: linked-helper\ndescription: Symlinked skill\n---\n',
    'utf8',
  );
  await symlink(externalDir, join(cwd, '.agents', 'skills', 'linked-helper'));

  const skills = discoverWorkspaceSkillCommands(cwd, { HOME: home });
  assert.deepEqual(skills, [
    { name: 'brainstorm', description: 'Workspace brainstorm skill', source: 'skill' },
    { name: 'linked-helper', description: 'Symlinked skill', source: 'skill' },
    {
      name: 'claude-only',
      description: 'Workspace Claude skill without explicit name',
      source: 'skill',
    },
    {
      name: 'user:deploy',
      description: 'User home deploy helper',
      argumentHint: '<env>',
      source: 'skill',
    },
  ]);

  // Runner-scoped discovery respects roots and optional command prefixes (e.g. Claude vs Pi).
  assert.deepEqual(
    discoverWorkspaceSkillCommands(cwd, { HOME: home }, { roots: ['.claude/skills'] }).map(
      (item) => item.name,
    ),
    ['claude-only', 'user:deploy'],
  );
  assert.deepEqual(
    discoverWorkspaceSkillCommands(
      cwd,
      { HOME: home },
      { roots: ['.agents/skills'], commandPrefix: 'skill:' },
    ).map((item) => item.name),
    ['skill:brainstorm', 'skill:linked-helper'],
  );
});

test('extractClaudeCommands, extractPiCommands, extractAcpCommands, and mergeAdvertisedCommands normalize cleanly', () => {
  const fromClaudeInit = extractClaudeCommands({
    commands: [
      { name: '/compact', description: 'Compact context', argumentHint: '[instructions]' },
      { name: 'clear', description: 'TUI only clear' },
      { name: 'review', description: 'Review changes' },
    ],
    skills: ['brainstorm'],
    slash_commands: ['brainstorm', 'clear', 'pr-comments'],
  });
  assert.deepEqual(fromClaudeInit, [
    { name: 'brainstorm', source: 'skill' },
    {
      name: 'compact',
      source: 'runner',
      description: 'Compact context',
      argumentHint: '[instructions]',
    },
    { name: 'review', source: 'runner', description: 'Review changes' },
    { name: 'pr-comments', source: 'runner' },
  ]);

  const fromPi = extractPiCommands({
    commands: [
      { name: 'farmslot-status', description: 'Show Farmslot status', source: 'extension' },
      { name: 'skill:codex-review', description: 'Run Codex review', source: 'skill' },
    ],
  });
  assert.deepEqual(fromPi, [
    { name: 'farmslot-status', source: 'runner', description: 'Show Farmslot status' },
    { name: 'skill:codex-review', source: 'skill', description: 'Run Codex review' },
  ]);

  const fromAcp = extractAcpCommands({
    availableCommands: [
      { name: 'explain', description: 'Explain selection', input: { hint: '<symbol>' } },
    ],
  });
  assert.deepEqual(fromAcp, [
    {
      name: 'explain',
      source: 'runner',
      description: 'Explain selection',
      argumentHint: '<symbol>',
    },
  ]);

  // Merging enriches bare runner-reported skills with SKILL.md descriptions without duplicating.
  const merged = mergeAdvertisedCommands(fromClaudeInit, [
    { name: 'brainstorm', description: 'Refine a raw idea', source: 'skill' },
    { name: 'local-only', description: 'Local skill', source: 'skill' },
  ]);
  assert.deepEqual(
    merged.find((item) => item.name === 'brainstorm'),
    { name: 'brainstorm', source: 'skill', description: 'Refine a raw idea' },
  );
  assert.equal(merged.filter((item) => item.name === 'brainstorm').length, 1);

  const fakeInfo: NativeSessionInfo = {
    id: 'sess-1',
    generation: '1',
    hostPid: 1,
    runner: 'claude',
    nativeSessionId: 'native-1',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'ctx',
    cwd: '/tmp',
    executable: '/usr/bin/claude',
    version: '2.1.322',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
  assert.equal(
    applySessionCommandsUpdate(
      fakeInfo,
      [{ name: 'brainstorm', description: 'Refine a raw idea', source: 'skill' }],
      fromClaudeInit,
    ),
    true,
  );
  assert.equal(
    applySessionCommandsUpdate(
      fakeInfo,
      [{ name: 'brainstorm', description: 'Refine a raw idea', source: 'skill' }],
      fromClaudeInit,
    ),
    false,
  );
  assert.equal(
    formatClaudeCompactionNotice({
      nativeSessionId: 's1',
      boundaryId: 'b1',
      completedAt: '2026-01-01T00:00:00.000Z',
      preTokens: 12000,
      postTokens: 2500,
    }),
    'Context compacted (12,000 → 2,500 tokens).',
  );
  assert.equal(formatClaudeCompactionNotice(undefined), 'Context compacted.');
});

test('NativeSessionManager seeds workspace skills and merges runner-advertised commands onto session snapshots', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'farmslot-mgr-cmds-'));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const sessionsDir = join(root, 'sessions');
  const executable = join(root, 'claude');
  await mkdir(cwd, { recursive: true });
  await mkdir(home, { recursive: true });
  // Claude seeds `.claude/skills` (not `.agents/skills`-only entries that Claude cannot run).
  await writeSkill(
    join(cwd, '.claude', 'skills'),
    'local-skill',
    '---\nname: local-skill\ndescription: Workspace local skill\n---\n',
  );
  await writeSkill(
    join(cwd, '.agents', 'skills'),
    'agents-only-skill',
    '---\nname: agents-only-skill\ndescription: Not seeded for Claude\n---\n',
  );
  const claudeFixture = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('2.1.322'); process.exit(0); }
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_request' && m.request.subtype === 'initialize') {
  send({
   type: 'control_response',
   response: {
    request_id: m.request_id,
    subtype: 'success',
    response: {
     commands: [{ name: 'review', description: 'Runner review command' }],
     skills: [{ name: 'local-skill' }],
    },
   },
  });
  return;
 }
 if (m.type === 'control_request') {
  send({
   type: 'control_response',
   response: { request_id: m.request_id, subtype: 'success', response: {} },
  });
 }
});
`;
  await writeFile(executable, claudeFixture, { mode: 0o700 });
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  const manager = new NativeSessionManager(sessionsDir);
  let sessionId = '';
  t.after(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (sessionId) await manager.close('owner', sessionId).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  const created = await manager.create(
    'owner',
    { runner: 'claude', cwd },
    undefined,
    undefined,
    executable,
  );
  sessionId = created.id;

  const expected: NonNullable<NativeSessionInfo['availableCommands']> = [
    { name: 'local-skill', source: 'skill', description: 'Workspace local skill' },
    { name: 'review', source: 'runner', description: 'Runner review command' },
  ];
  const bundled = discoverAdapterSkills(undefined, {
    cwd,
    env: { HOME: home },
    readOnly: false,
    standalone: true,
  });
  assert.ok(bundled.some((item) => item.name === 'farmslot-drop'));

  assert.deepEqual(created.availableCommands, mergeAdvertisedCommands(expected, bundled));
  const readBack = manager.read('owner', sessionId);
  assert.deepEqual(readBack.session.availableCommands, created.availableCommands);
  // The catalog is detail-only: list rows stay small.
  const listed = manager.list('owner').find((item) => item.id === sessionId);
  assert.ok(listed);
  assert.equal('availableCommands' in listed, false);
});

test('standalone chats discover bundled skills after workspace skills and skip read-only launches', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'bundled-skills-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { HOME: cwd };
  await writeSkill(
    join(cwd, '.agents/skills'),
    'farmslot-drop',
    '---\nname: farmslot-drop\ndescription: Local override\n---\n',
  );
  await writeSkill(join(cwd, '.claude/skills'), 'local-only', '---\nname: local-only\n---\n');
  const options = { cwd, env, readOnly: false, standalone: true };
  const skills = discoverAdapterSkills(undefined, options);
  assert.ok(!skills.some((s) => s.name === 'local-only'));
  assert.notEqual(skills.find((s) => s.name === 'farmslot-drop')?.description, 'Local override');
  const scoped = discoverAdapterSkills({ roots: ['.claude/skills'] }, options);
  assert.match(
    resolveBundledSkill('/farmslot-drop board', structuredClone(scoped)),
    /farmslot-drop\/SKILL.md/,
  );
  assert.ok(scoped.some((s) => s.name === 'local-only'));
  assert.ok(skills.some((s) => s.name === 'farmslot-session'));
  assert.ok(skills.some((s) => s.name === 'task-resume'));
  assert.deepEqual(discoverAdapterSkills(undefined, { ...options, readOnly: true }), []);
  assert.match(resolveBundledSkill('/farmslot-drop board', skills), /farmslot-drop\/SKILL.md/);
  const local = discoverAdapterSkills({ roots: ['.agents/skills'] }, options);
  assert.equal(local.find((s) => s.name === 'farmslot-drop')?.description, 'Local override');
  assert.equal(resolveBundledSkill('/farmslot-drop board', local), '/farmslot-drop board');
  assert.match(resolveBundledSkill('/farmslot-session', skills), /farmslot-session\/SKILL.md/);
  assert.match(bundledSkillInstructions(skills) ?? '', /viewUrl/);
  assert.equal(
    bundledSkillInstructions(discoverAdapterSkills(undefined, { ...options, standalone: false })),
    undefined,
  );
});

/** Runs `script` in a fresh process with tsx; `blockSkills` makes `@farmslot/skills` unresolvable. */
async function runIsolated(
  script: string,
  blockSkills: boolean,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  // `createRequire().resolve` goes through Module._resolveFilename on every supported Node.
  const hook = blockSkills
    ? `import Module from 'node:module';
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request.startsWith('@farmslot/skills'))
    throw Object.assign(new Error("Cannot find module '" + request + "'"), { code: 'MODULE_NOT_FOUND' });
  return resolveFilename.call(this, request, ...rest);
};
`
    : '';
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', hook + script],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: { ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.json' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { code, stdout, stderr };
}

test('importing native commands needs no @farmslot/skills; bundled discovery resolves it or fails loudly', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'bundled-skills-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const commands = JSON.stringify(new URL('./commands.ts', import.meta.url).href);
  const discover = `const m = await import(${commands});
console.log('imported');
const found = m.discoverWorkspaceSkillCommands(${JSON.stringify(cwd)}, { HOME: ${JSON.stringify(cwd)} }, undefined, true);
console.log(JSON.stringify(found.filter((skill) => skill.bundled).map((skill) => skill.name)));`;

  // Installed: discovery finds the real bundled skills directory.
  const installed = await runIsolated(discover, false);
  assert.equal(installed.code, 0, installed.stderr);
  const names: unknown = JSON.parse(installed.stdout.trim().split('\n').at(-1) ?? '[]');
  assert.ok(Array.isArray(names) && names.includes('farmslot-session'), installed.stdout);

  // Missing: the import succeeds, and only bundled discovery fails, naming the module.
  const missing = await runIsolated(discover, true);
  assert.notEqual(missing.code, 0);
  assert.equal(missing.stdout.trim(), 'imported');
  assert.match(missing.stderr, /Cannot find module '@farmslot\/skills\/package\.json'/);
});
