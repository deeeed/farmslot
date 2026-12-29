import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runnerRuntimeDir } from './lib/runner-runtime.cjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporaryDirectories = new Set();
function temporaryDirectory(prefix) {
  const directory = fs.mkdtempSync(prefix);
  temporaryDirectories.add(directory);
  runtimeRoots.add(path.dirname(runnerRuntimeDir(directory)));
  return directory;
}
const runtimeRoots = new Set();
after(() => {
  for (const dir of [...runtimeRoots, ...temporaryDirectories])
    fs.rmSync(dir, { recursive: true, force: true });
});
const INSTALLER = path.join(ROOT, 'scripts', 'install-runner-observability.mjs');

function installToTempDir(runner = 'claude', existingRepo, env) {
  const repo = existingRepo ?? temporaryDirectory(path.join(os.tmpdir(), 'obs-install-'));
  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      runner,
      '--repo',
      repo,
      '--runtime-dir',
      '.agent',
      '--slot-id',
      'install-test',
    ],
    {
      stdio: 'pipe',
      env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(repo, '.unused-claude-user'), ...env },
    },
  );
  runtimeRoots.add(path.dirname(runnerRuntimeDir(repo)));
  const obsDir = path.join(runnerRuntimeDir(repo), '.observability');
  const hookPath = path.join(obsDir, 'bin', 'farmslot-observability-hook.mjs');
  const claudeSettingsPath = path.join(obsDir, 'claude-settings.json');
  return { repo, obsDir, hookPath, claudeSettingsPath };
}

function runHook(hookPath, obsDir, payload, runner = 'claude') {
  execFileSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    env: {
      ...process.env,
      FARMSLOT_OBS_DIR: obsDir,
      FARMSLOT_SLOT_ID: 'install-test',
      FARMSLOT_RUNNER: runner,
      TMUX_PANE: '%1',
    },
  });
}

for (const runner of ['claude', 'pi']) {
  test(`${runner} fresh install leaves git status and repository lint unchanged`, async () => {
    const { ESLint } = createRequire(path.join(ROOT, 'packages/agent-runtime/package.json'))(
      'eslint',
    );
    const scratch = temporaryDirectory(path.join(os.tmpdir(), 'obs-clean-checkout-'));
    const repo = path.join(scratch, 'product');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'source.js'), 'const source = 1;\n');
    execFileSync('git', ['init', '-q', repo]);
    const status = () =>
      execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' });
    const before = status();
    const { obsDir } = installToTempDir(runner, repo, {
      HOME: scratch,
      GROK_HOME: path.join(scratch, '.grok'),
    });
    assert.equal(status(), before);
    assert.equal(fs.existsSync(path.join(repo, '.agent')), false);
    assert.equal(fs.existsSync(path.join(repo, '.observability')), false);
    assert.ok(!obsDir.startsWith(repo + path.sep));
    const lint = new ESLint({
      cwd: repo,
      overrideConfigFile: true,
      overrideConfig: [{ files: ['**/*.js', '**/*.mjs', '**/*.ts'] }],
    });
    const results = await lint.lintFiles(['.']);
    assert.deepEqual(
      results.map((result) => path.relative(repo, result.filePath)),
      ['source.js'],
    );
    assert.equal(
      results.reduce((count, result) => count + result.errorCount, 0),
      0,
    );
  });
}

for (const runner of ['claude', 'pi']) {
  test(`${runner} executable helpers stay outside product lint, including legacy installs`, async (t) => {
    const { ESLint } = createRequire(path.join(ROOT, 'packages/agent-runtime/package.json'))(
      'eslint',
    );
    const scratch = temporaryDirectory(path.join(os.tmpdir(), 'obs-lint-regression-'));
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const temporary = path.join(scratch, 'temporary');
    const home = path.join(scratch, 'home');
    fs.mkdirSync(temporary);
    fs.mkdirSync(home);
    const repo = path.join(scratch, runner);
    const obsDir = path.join(repo, '.agent', '.observability');
    const binDir = path.join(obsDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'retained.mjs'), 'export const retained = true;\n');
    const legacyExtension = path.join(obsDir, 'pi-farmslot-task.mjs');
    fs.writeFileSync(legacyExtension, 'export const legacy = true;\n');
    fs.writeFileSync(path.join(obsDir, 'session.json'), '{"retained":true}\n');
    fs.writeFileSync(path.join(repo, 'source.js'), 'const source = 1;\n');
    const env = { HOME: home, GROK_HOME: path.join(home, '.grok'), TMPDIR: temporary };
    installToTempDir(runner, repo, env);
    // The state moves out and no link is left at the old path (ADR-032 Amendment 1).
    assert.equal(fs.lstatSync(obsDir, { throwIfNoEntry: false }), undefined);
    const externalObs = path.join(runnerRuntimeDir(repo), '.observability');
    const externalBin = path.join(externalObs, 'bin');
    assert.equal(
      fs.readFileSync(path.join(externalObs, 'session.json'), 'utf8'),
      '{"retained":true}\n',
    );
    assert.ok(fs.existsSync(path.join(externalBin, 'retained.mjs')));
    assert.equal(fs.existsSync(path.join(externalObs, 'pi-farmslot-task.mjs')), false);
    assert.ok(fs.existsSync(path.join(externalBin, 'pi-farmslot-task.mjs')));
    installToTempDir(runner, repo, env);
    const otherTemporary = path.join(scratch, 'other-temporary');
    fs.mkdirSync(otherTemporary);
    installToTempDir(runner, repo, { ...env, TMPDIR: otherTemporary });
    const lint = new ESLint({
      cwd: repo,
      overrideConfigFile: true,
      overrideConfig: [{ files: ['**/*.js', '**/*.mjs', '**/*.ts'] }],
    });
    const results = await lint.lintFiles(['.']);
    assert.deepEqual(
      results.map((result) => path.relative(repo, result.filePath)),
      ['source.js'],
    );
    assert.equal(
      results.reduce((total, result) => total + result.errorCount, 0),
      0,
    );
  });
}

test('claude install registers hooks in Farmslot runtime without modifying repository settings', () => {
  const { repo, claudeSettingsPath } = installToTempDir('claude');
  const settings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  assert.equal(settings.promptSuggestionEnabled, false);
  const registered = Object.keys(settings.hooks).sort();
  assert.deepEqual(registered, [
    'Notification',
    'PostCompact',
    'PostToolUse',
    'PreCompact',
    'PreToolUse',
    'SessionStart',
    'Stop',
    'StopFailure',
    'SubagentStop',
    'UserPromptSubmit',
  ]);
  assert.equal(fs.existsSync(path.join(repo, '.claude')), false);
});

test('claude install removes legacy Farmslot-only repository settings', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-legacy-only-'));
  const settingsDir = path.join(repo, '.claude');
  fs.mkdirSync(settingsDir);
  fs.writeFileSync(
    path.join(settingsDir, 'settings.local.json'),
    JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: 'command',
                command: "FARMSLOT_OBS_DIR='/old' node '/old/farmslot-observability-hook.mjs'",
              },
            ],
          },
        ],
      },
      statusLine: { type: 'command', command: "node '/old/farmslot-statusline.mjs'" },
    }),
  );

  installToTempDir('claude', repo);

  assert.equal(fs.existsSync(settingsDir), false);
});

test('claude install preserves non-Farmslot repository settings while removing legacy entries', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-legacy-mixed-'));
  const settingsDir = path.join(repo, '.claude');
  const settingsPath = path.join(settingsDir, 'settings.local.json');
  fs.mkdirSync(settingsDir);
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      theme: 'dark',
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: 'command',
                command: "FARMSLOT_OBS_DIR='/old' node '/old/farmslot-observability-hook.mjs'",
              },
              { type: 'command', command: 'node user-hook.mjs' },
            ],
          },
        ],
      },
    }),
  );

  installToTempDir('claude', repo);

  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(settings.theme, 'dark');
  assert.equal(settings.hooks.UserPromptSubmit[0].hooks.length, 1);
  assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].command, 'node user-hook.mjs');
});

test('claude install does not traverse a symlinked repository settings directory', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-linked-dir-'));
  const externalDir = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-external-'));
  const externalSettings = path.join(externalDir, 'settings.local.json');
  const original = JSON.stringify({
    hooks: {
      Stop: [
        {
          hooks: [{ type: 'command', command: "node '/external/farmslot-observability-hook.mjs'" }],
        },
      ],
    },
  });
  fs.writeFileSync(externalSettings, original);
  fs.symlinkSync(externalDir, path.join(repo, '.claude'), 'dir');

  installToTempDir('claude', repo);

  assert.ok(fs.lstatSync(path.join(repo, '.claude')).isSymbolicLink());
  assert.equal(fs.readFileSync(externalSettings, 'utf8'), original);
});

test('claude install sanitizes a linked settings file without mutating its target', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-linked-file-'));
  const settingsDir = path.join(repo, '.claude');
  const settingsPath = path.join(settingsDir, 'settings.local.json');
  const externalSettings = path.join(
    temporaryDirectory(path.join(os.tmpdir(), 'obs-install-external-')),
    'settings.json',
  );
  const original = JSON.stringify({
    theme: 'dark',
    hooks: {
      Stop: [
        {
          hooks: [{ type: 'command', command: "node '/external/farmslot-observability-hook.mjs'" }],
        },
      ],
    },
  });
  fs.mkdirSync(settingsDir);
  fs.writeFileSync(externalSettings, original);
  fs.symlinkSync(externalSettings, settingsPath);

  installToTempDir('claude', repo);

  assert.equal(fs.readFileSync(externalSettings, 'utf8'), original);
  assert.equal(fs.lstatSync(settingsPath).isSymbolicLink(), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { theme: 'dark' });
});

test('claude install relocates a legacy backup after Farmslot settings were removed', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-legacy-backup-'));
  const settingsDir = path.join(repo, '.claude');
  const backupPath = path.join(settingsDir, 'settings.local.json.farmslot-backup');
  fs.mkdirSync(settingsDir);
  fs.writeFileSync(backupPath, '{"legacy":true}\n');

  const { obsDir } = installToTempDir('claude', repo);

  assert.equal(fs.existsSync(settingsDir), false);
  assert.equal(
    fs.readFileSync(path.join(obsDir, 'legacy-claude-settings.farmslot-backup'), 'utf8'),
    '{"legacy":true}\n',
  );
});

test('claude install removes a stale compatibility symlink and remains idempotent', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-stale-link-'));
  const compat = path.join(repo, '.observability');
  fs.symlinkSync(path.join(repo, '.agent', '.observability'), compat, 'dir');

  for (let i = 0; i < 2; i += 1) {
    execFileSync(
      process.execPath,
      [
        INSTALLER,
        '--runner',
        'claude',
        '--repo',
        repo,
        '--runtime-dir',
        'temp/recipe/runtime',
        '--slot-id',
        'install-test-stale-link',
      ],
      { stdio: 'pipe' },
    );
  }

  const expected = path.join(runnerRuntimeDir(repo, 'temp/recipe/runtime'), '.observability');
  runtimeRoots.add(runnerRuntimeDir(repo, 'temp/recipe/runtime'));
  assert.equal(fs.lstatSync(compat, { throwIfNoEntry: false }), undefined);
  assert.ok(fs.existsSync(path.join(expected, 'bin', 'farmslot-observability-hook.mjs')));
  const settings = fs.readFileSync(path.join(expected, 'claude-settings.json'), 'utf8');
  assert.match(settings, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'u'));
  assert.doesNotMatch(settings, /\.agent\/\.observability/u);
});

test('install removes the old-path links an earlier install left in the checkout', () => {
  // A gate reviewer's plugin cache reached the product's typecheck through
  // <checkout>/<runtime_dir>/codex-home, a link the 10-16 migration left behind.
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-old-links-'));
  const runtimeDir = 'temp/farmslot';
  const external = runnerRuntimeDir(repo, runtimeDir);
  runtimeRoots.add(external);
  const legacy = path.join(repo, runtimeDir);
  fs.mkdirSync(path.join(external, 'codex-home', 'plugins', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(external, 'codex-home', 'plugins', 'cache', 'template.ts'), '');
  fs.mkdirSync(path.join(external, '.observability'), { recursive: true });
  fs.mkdirSync(legacy, { recursive: true });
  fs.symlinkSync(path.join(external, 'codex-home'), path.join(legacy, 'codex-home'), 'dir');
  fs.symlinkSync(path.join(external, '.observability'), path.join(legacy, '.observability'), 'dir');

  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'claude',
      '--repo',
      repo,
      '--runtime-dir',
      runtimeDir,
      '--slot-id',
      'install-test-old-links',
    ],
    { stdio: 'pipe' },
  );

  for (const name of ['codex-home', '.observability'])
    assert.equal(fs.lstatSync(path.join(legacy, name), { throwIfNoEntry: false }), undefined);
  assert.ok(fs.existsSync(path.join(external, 'codex-home', 'plugins', 'cache', 'template.ts')));
  assert.ok(fs.existsSync(path.join(external, '.observability', 'claude-settings.json')));
});

test('install keeps a link at the old path that points somewhere other than the runner state', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-foreign-link-'));
  const runtimeDir = 'temp/farmslot';
  runtimeRoots.add(runnerRuntimeDir(repo, runtimeDir));
  const legacy = path.join(repo, runtimeDir);
  fs.mkdirSync(legacy, { recursive: true });
  const foreign = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-foreign-'));
  fs.symlinkSync(foreign, path.join(legacy, 'codex-home'), 'dir');

  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'claude',
      '--repo',
      repo,
      '--runtime-dir',
      runtimeDir,
      '--slot-id',
      'install-test-foreign-link',
    ],
    { stdio: 'pipe' },
  );

  assert.equal(fs.readlinkSync(path.join(legacy, 'codex-home')), foreign);
});

test('claude install preserves a non-symlink compatibility directory', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-real-dir-'));
  const compat = path.join(repo, '.observability');
  fs.mkdirSync(compat);
  fs.writeFileSync(path.join(compat, 'operator-file'), 'keep\n');

  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'claude',
      '--repo',
      repo,
      '--runtime-dir',
      'temp/recipe/runtime',
      '--slot-id',
      'install-test-real-dir',
    ],
    { stdio: 'pipe' },
  );

  assert.ok(!fs.lstatSync(compat).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(compat, 'operator-file'), 'utf8'), 'keep\n');
});

test('installed hook writes JSONL records and atomic per-session and per-pane snapshots', () => {
  const { obsDir, hookPath } = installToTempDir();
  const logPath = path.join(obsDir, 'hooks.jsonl');
  const hookSrc = fs.readFileSync(hookPath, 'utf8');
  assert.doesNotMatch(
    hookSrc,
    /\+\s*['"]\\n['"]/,
    'hook must not append literal backslash-n characters',
  );

  runHook(hookPath, obsDir, { hook_event_name: 'SessionStart', session_id: 'a' });
  runHook(hookPath, obsDir, { hook_event_name: 'Stop', session_id: 'a' });
  runHook(hookPath, obsDir, {
    hook_event_name: 'Notification',
    notification_type: 'idle_prompt',
    message: 'Claude is waiting for your input',
    session_id: 'a',
  });

  const raw = fs.readFileSync(logPath, 'utf8');
  const lines = raw.split('\n').filter((line) => line.trim());
  assert.equal(lines.length, 3, `expected 3 JSONL lines, got raw=${JSON.stringify(raw)}`);
  assert.equal(JSON.parse(lines[0]).hook_event_name, 'SessionStart');
  assert.equal(JSON.parse(lines[1]).hook_event_name, 'Stop');
  assert.equal(JSON.parse(lines[2]).notification_type, 'idle_prompt');
  assert.equal(raw.at(-1), '\n', 'each append should end with a real newline byte');
  const sessionState = JSON.parse(
    fs.readFileSync(path.join(obsDir, 'sessions', `${encodeURIComponent('a')}.json`), 'utf8'),
  );
  assert.equal(sessionState.hook_event_name, 'Notification');
  assert.equal(sessionState.notification_type, 'idle_prompt');
  assert.equal(sessionState.session_id, 'a');
  const paneState = JSON.parse(
    fs.readFileSync(path.join(obsDir, 'panes', `${encodeURIComponent('%1')}.json`), 'utf8'),
  );
  assert.equal(paneState.hook_event_name, 'Notification');
  assert.equal(paneState.session_id, 'a');
  assert.equal(paneState.tmuxPane, '%1');
});

function grokTrustedFolderCount(content, folder) {
  return content.split(/\r?\n/).filter((line) => line.includes(`[folders."${folder}"]`)).length;
}

function installGrokTrust(repo, env) {
  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'grok',
      '--repo',
      repo,
      '--runtime-dir',
      '.agent',
      '--slot-id',
      'install-test',
    ],
    { stdio: 'pipe', env: { ...process.env, GROK_HOME: '', ...env } },
  );
}

test('grok install seeds directory trust in ~/.grok/trusted_folders.toml and stays idempotent', () => {
  const home = temporaryDirectory(path.join(os.tmpdir(), 'grok-home-'));
  // `#` and `]` inside the quoted key are content, not TOML syntax; a re-install
  // must still recognise the entry it wrote.
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'grok repo #] "q"-'));
  const trustedPath = path.join(home, '.grok', 'trusted_folders.toml');
  fs.mkdirSync(path.dirname(trustedPath), { recursive: true });
  fs.writeFileSync(
    trustedPath,
    '[folders."/Users/someone/dev/other"] # kept\r\ntrusted = true\r\ndecided_at = 1788418308\r\n',
  );
  installGrokTrust(repo, { HOME: home });
  const first = fs.readFileSync(trustedPath, 'utf8');
  assert.match(
    first,
    /^\[folders\."\/Users\/someone\/dev\/other"\] # kept\r\ntrusted = true\r\ndecided_at = 1788418308/,
  );
  assert.equal(grokTrustedFolderCount(first, '/Users/someone/dev/other'), 1);
  const realRepo = fs.realpathSync(repo);
  assert.ok(
    first.includes(`[folders."${realRepo.replace(/"/g, '\\"')}"]\ntrusted = true\ndecided_at = `),
    first,
  );
  assert.ok(
    !fs.existsSync(path.join(repo, '.agent')),
    'grok install writes nothing into the checkout',
  );
  installGrokTrust(repo, { HOME: home });
  assert.equal(
    fs.readFileSync(trustedPath, 'utf8'),
    first,
    'second install leaves the file unchanged',
  );
  assert.equal(grokTrustedFolderCount(first, realRepo.replace(/"/g, '\\"')), 1);
});

test('grok install honours GROK_HOME and creates the trust store when absent', () => {
  const home = temporaryDirectory(path.join(os.tmpdir(), 'grok-home-unused-'));
  const grokHome = temporaryDirectory(path.join(os.tmpdir(), 'grok-home-override-'));
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'grok-repo-'));
  installGrokTrust(repo, { HOME: home, GROK_HOME: grokHome });
  assert.ok(!fs.existsSync(path.join(home, '.grok')), 'HOME is untouched when GROK_HOME is set');
  const content = fs.readFileSync(path.join(grokHome, 'trusted_folders.toml'), 'utf8');
  assert.ok(content.includes(`[folders."${fs.realpathSync(repo)}"]\ntrusted = true\n`), content);
});

test('grok install trusts the shared Git root for a worktree', () => {
  const home = temporaryDirectory(path.join(os.tmpdir(), 'grok-home-worktree-'));
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'grok-repo-worktree-'));
  const worktree = path.join(path.dirname(repo), `${path.basename(repo)}-slot`);
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', [
    '-C',
    repo,
    '-c',
    'commit.gpgsign=false',
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-qm',
    'initial',
  ]);
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', worktree]);

  installGrokTrust(worktree, { HOME: home });
  const trustedPath = path.join(home, '.grok', 'trusted_folders.toml');
  const first = fs.readFileSync(trustedPath, 'utf8');
  assert.equal(grokTrustedFolderCount(first, fs.realpathSync(repo)), 1);
  assert.equal(grokTrustedFolderCount(first, fs.realpathSync(worktree)), 1);
  installGrokTrust(worktree, { HOME: home });
  assert.equal(fs.readFileSync(trustedPath, 'utf8'), first);
});

test('codex install keeps project hooks and config clean while isolating managed hooks', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-codex-'));
  fs.mkdirSync(path.join(repo, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.codex', 'hooks.json'),
    `${JSON.stringify(
      {
        hooks: {
          Stop: [
            {
              hooks: [{ type: 'command', command: 'node /tmp/omx-codex-native-hook.mjs' }],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );
  fs.writeFileSync(path.join(repo, '.codex', 'config.toml'), '[features]\nhooks = true\n');
  const projectHooksBefore = fs.readFileSync(path.join(repo, '.codex', 'hooks.json'), 'utf8');

  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'codex',
      '--repo',
      repo,
      '--runtime-dir',
      '.agent',
      '--slot-id',
      'install-test-codex',
    ],
    { stdio: 'pipe' },
  );

  const projectHooksPath = path.join(repo, '.codex', 'hooks.json');
  const projectHooksDoc = JSON.parse(fs.readFileSync(projectHooksPath, 'utf8'));
  assert.equal(projectHooksDoc.hooks.Stop.length, 1);
  assert.match(projectHooksDoc.hooks.Stop[0].hooks[0].command, /omx-codex-native-hook/u);
  assert.equal(fs.readFileSync(projectHooksPath, 'utf8'), projectHooksBefore);
  assert.equal(
    fs.readFileSync(path.join(repo, '.codex', 'config.toml'), 'utf8'),
    '[features]\nhooks = true\n',
  );

  const codexHome = path.join(runnerRuntimeDir(repo), 'codex-home');
  const hooksDoc = JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8'));
  const stopEntries = hooksDoc.hooks.Stop;
  assert.ok(Array.isArray(stopEntries));
  assert.equal(stopEntries.length, 1);
  const commands = stopEntries.flatMap((entry) => entry.hooks.map((hook) => hook.command));
  assert.ok(!commands.some((cmd) => cmd.includes('omx-codex-native-hook.mjs')));
  assert.ok(commands.some((cmd) => cmd.includes('farmslot-observability-hook.mjs')));

  const codexEvents = Object.keys(hooksDoc.hooks).sort();
  assert.deepEqual(codexEvents, [
    'PostCompact',
    'PostToolUse',
    'PreCompact',
    'PreToolUse',
    'SessionStart',
    'Stop',
    'UserPromptSubmit',
  ]);
  assert.ok(!codexEvents.includes('Notification'));
  assert.ok(!codexEvents.includes('StopFailure'));
  assert.ok(!codexEvents.includes('SubagentStop'));

  assert.ok(fs.existsSync(codexHome));
  const codexHomeConfig = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  assert.match(codexHomeConfig, /hooks\s*=\s*true/);
  assert.match(codexHomeConfig, /trusted_hash = "sha256:[a-f0-9]{64}"/);
  assert.ok(fs.existsSync(path.join(codexHome, 'hooks.json')));

  const obsDir = path.join(runnerRuntimeDir(repo), '.observability');
  const hookPath = path.join(obsDir, 'bin', 'farmslot-observability-hook.mjs');
  runHook(hookPath, obsDir, { hook_event_name: 'UserPromptSubmit', session_id: 'c1' }, 'codex');
  const row = JSON.parse(fs.readFileSync(path.join(obsDir, 'hooks.jsonl'), 'utf8').trim());
  assert.equal(row.runner, 'codex');
});

test('codex install preserves live project-hook edits during legacy cleanup', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-codex-migrate-'));
  const codexDir = path.join(repo, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const originalHook = { type: 'command', command: 'node /tmp/original.mjs' };
  const addedHook = { type: 'command', command: 'node /tmp/operator-added.mjs' };
  fs.writeFileSync(
    path.join(codexDir, 'hooks.json.farmslot-backup'),
    `${JSON.stringify({ hooks: { Stop: [{ hooks: [originalHook] }] } })}\n`,
  );
  fs.writeFileSync(
    path.join(codexDir, 'hooks.json'),
    `${JSON.stringify({
      hooks: {
        Stop: [
          { hooks: [addedHook] },
          { hooks: [{ type: 'command', command: 'node /tmp/farmslot-observability-hook.mjs' }] },
        ],
      },
    })}\n`,
  );
  fs.writeFileSync(
    path.join(codexDir, 'config.toml.farmslot-backup'),
    '[features]\nfoo = true\nhooks = true\n',
  );
  fs.writeFileSync(
    path.join(codexDir, 'config.toml'),
    '[features]\nfoo = true\nhooks = false\n\n[operator]\nadded = true\n',
  );

  installToTempDir('codex', repo);

  const projectHooks = fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf8');
  assert.doesNotMatch(projectHooks, /original\.mjs/u);
  assert.match(projectHooks, /operator-added\.mjs/u);
  assert.doesNotMatch(projectHooks, /farmslot-observability/u);
  const projectConfig = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
  assert.match(projectConfig, /foo = true/u);
  assert.match(projectConfig, /\[operator\]\nadded = true/u);
  assert.match(projectConfig, /hooks = false/u);

  fs.writeFileSync(
    path.join(codexDir, 'hooks.json'),
    `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ ...addedHook, command: 'node /tmp/latest.mjs' }] }] } })}\n`,
  );
  installToTempDir('codex', repo);
  const isolatedHooks = fs.readFileSync(
    path.join(runnerRuntimeDir(repo), 'codex-home', 'hooks.json'),
    'utf8',
  );
  assert.match(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf8'), /latest\.mjs/u);
  assert.doesNotMatch(isolatedHooks, /latest\.mjs/u);
  assert.doesNotMatch(isolatedHooks, /original\.mjs/u);
  assert.doesNotMatch(isolatedHooks, /operator-added\.mjs/u);
  assert.match(isolatedHooks, /farmslot-observability/u);

  fs.unlinkSync(path.join(codexDir, 'hooks.json'));
  installToTempDir('codex', repo);
  const isolatedWithoutProjectHooks = fs.readFileSync(
    path.join(runnerRuntimeDir(repo), 'codex-home', 'hooks.json'),
    'utf8',
  );
  assert.doesNotMatch(isolatedWithoutProjectHooks, /latest\.mjs/u);
  assert.match(isolatedWithoutProjectHooks, /farmslot-observability/u);
});

test('codex legacy cleanup restores owned project files without losing operator edits', () => {
  const farmslotHook = {
    hooks: [{ type: 'command', command: 'node farmslot-observability-hook.mjs' }],
  };
  const cases = [
    {
      files: {
        'hooks.json.farmslot-backup': '{}\n',
        'hooks.json': `${JSON.stringify({ hooks: { Stop: [farmslotHook] } })}\n`,
      },
      expected: { 'hooks.json': '{}\n' },
    },
    {
      files: {
        'config.toml.farmslot-backup': '[features]\nhooks = false\n',
        'config.toml': '[features]\nhooks = true\n\n[operator]\nadded = true\n',
      },
      expected: { 'config.toml': '[features]\nhooks = false\n\n[operator]\nadded = true\n' },
    },
    {
      files: {
        'config.toml.farmslot-backup':
          '[operator]\nnotes = """\n[features]\n"""\n\n[features]\nhooks = false\n',
        'config.toml':
          '[operator]\nnotes = """\n[features]\n"""\nadded = true\n\n[features]\nhooks = true\n',
      },
      expected: {
        'config.toml':
          '[operator]\nnotes = """\n[features]\n"""\nadded = true\n\n[features]\nhooks = false\n',
      },
    },
    {
      files: {
        'hooks.json': `${JSON.stringify({ hooks: { Stop: [farmslotHook] } })}\n`,
        'config.toml': '[features]\nhooks = true\n\n[operator]\nadded = true\n',
      },
      expected: { 'config.toml': '[features]\nhooks = true\n\n[operator]\nadded = true\n' },
      missing: ['hooks.json'],
    },
    {
      files: {
        'config.toml': '[features]\nhooks = true\n',
      },
      expected: { 'config.toml': '[features]\nhooks = true\n' },
    },
  ];

  for (const { files, expected, missing = [] } of cases) {
    const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-codex-clean-migrate-'));
    const codexDir = path.join(repo, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(codexDir, name), content);
    }
    installToTempDir('codex', repo);
    for (const [name, content] of Object.entries(expected)) {
      assert.equal(fs.readFileSync(path.join(codexDir, name), 'utf8'), content);
    }
    for (const name of missing) assert.equal(fs.existsSync(path.join(codexDir, name)), false);
  }
});

test('codex legacy cleanup replaces a hook symlink without modifying its target', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-codex-symlink-migrate-'));
  const codexDir = path.join(repo, '.codex');
  const target = path.join(repo, 'shared-hooks.json');
  const content = `${JSON.stringify({
    hooks: {
      Stop: [
        { hooks: [{ type: 'command', command: 'node operator-hook.mjs' }] },
        { hooks: [{ type: 'command', command: 'node farmslot-observability-hook.mjs' }] },
      ],
    },
  })}\n`;
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(target, content);
  fs.symlinkSync(target, path.join(codexDir, 'hooks.json'));

  installToTempDir('codex', repo);

  assert.equal(fs.readFileSync(target, 'utf8'), content);
  assert.equal(fs.lstatSync(path.join(codexDir, 'hooks.json')).isSymbolicLink(), false);
  assert.doesNotMatch(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf8'), /farmslot/u);
});

test('codex install never writes through a stale codex-home config.toml symlink to the global config', () => {
  // Regression: a codex-home/config.toml symlinked to the operator's global ~/.codex/config.toml
  // (left by an older launch path) made the installer read the global config, append its hook-trust
  // block, and write it BACK through the symlink — corrupting the global config (duplicate [features],
  // which broke codex everywhere). The installer must drop the symlink and write a real isolated file.
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-symlink-'));
  const sentinel = path.join(repo, 'sentinel-global.toml');
  fs.writeFileSync(sentinel, '[features]\nhooks = true\n\n[notice]\nx = 1\n');
  const codexHome = path.join(runnerRuntimeDir(repo), 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const homeConfig = path.join(codexHome, 'config.toml');
  fs.symlinkSync(sentinel, homeConfig);
  const before = fs.readFileSync(sentinel, 'utf8');

  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'codex',
      '--repo',
      repo,
      '--runtime-dir',
      '.agent',
      '--slot-id',
      'install-test-symlink',
    ],
    { stdio: 'pipe' },
  );

  assert.equal(
    fs.readFileSync(sentinel, 'utf8'),
    before,
    'global config (symlink target) must be untouched — no write-through',
  );
  assert.ok(
    !fs.lstatSync(homeConfig).isSymbolicLink(),
    'stale symlink must be replaced by a real isolated file',
  );
  const homeContent = fs.readFileSync(homeConfig, 'utf8');
  assert.equal(
    (homeContent.match(/^\[features\]/gm) || []).length,
    1,
    'home config must have a single [features] section (no duplicate-key corruption)',
  );
});

function writeOperatorCodexConfig(home, body) {
  const globalConfig = path.join(home, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(globalConfig), { recursive: true });
  fs.writeFileSync(globalConfig, body);
  return globalConfig;
}

function installCodexHome(repo, home, slotId = 'install-test-codex-lb') {
  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'codex',
      '--repo',
      repo,
      '--runtime-dir',
      '.agent',
      '--slot-id',
      slotId,
    ],
    { stdio: 'pipe', env: { ...process.env, HOME: home } },
  );
  return fs.readFileSync(path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml'), 'utf8');
}

const CODEX_LB_TABLE = [
  '[model_providers.codex-lb]',
  'name = "openai"',
  'base_url = "http://127.0.0.1:2455/backend-api/codex"',
  'wire_api = "responses"',
  'env_key = "CODEX_LB_API_KEY"',
].join('\n');

test('codex-home ignores model_provider lines inside a root multiline string', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-multiline-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-multiline-'));
  writeOperatorCodexConfig(
    fakeHome,
    [
      'model_provider = "codex-lb"',
      'developer_instructions = """',
      'model_provider = "fake-lb"',
      '[model_providers.fake-lb]',
      '"""',
      '',
      CODEX_LB_TABLE,
      '',
    ].join('\n'),
  );
  const isolated = installCodexHome(repo, fakeHome, 'install-test-multiline');
  assert.match(isolated, /^model_provider = "codex-lb"$/m);
  assert.doesNotMatch(isolated, /model_provider = "fake-lb"/);
  assert.match(isolated, /^\[model_providers\.codex-lb\]$/m);
});

test('codex-home config copies operator model_provider routing without writing through to global', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-codex-lb-routing-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-'));
  const globalConfig = writeOperatorCodexConfig(
    fakeHome,
    [
      'model = "gpt-5.6-sol"',
      'model_provider = "codex-lb"',
      '',
      CODEX_LB_TABLE,
      '',
      '[notice]',
      'hide_rate_limit_model_nudge = true',
      '',
    ].join('\n'),
  );

  const isolated = installCodexHome(repo, fakeHome);
  assert.match(isolated, /^model_provider = "codex-lb"$/m);
  assert.match(isolated, /^# farmslot-managed-model-provider = "codex-lb"$/m);
  assert.match(isolated, /^\[model_providers\.codex-lb\]$/m);
  assert.match(isolated, /base_url = "http:\/\/127\.0\.0\.1:2455\/backend-api\/codex"/);
  assert.doesNotMatch(isolated, /hide_rate_limit_model_nudge/);
  assert.equal(
    fs.readFileSync(globalConfig, 'utf8').includes('hide_rate_limit_model_nudge'),
    true,
    'global config must stay untouched',
  );
});

test('codex-home is marked usable without auth.json only while its provider needs no OpenAI auth', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-provider-auth-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-provider-auth-'));
  const marker = path.join(runnerRuntimeDir(repo), 'codex-home', '.farmslot-provider-auth');
  const authLink = path.join(runnerRuntimeDir(repo), 'codex-home', 'auth.json');
  writeOperatorCodexConfig(
    fakeHome,
    ['model_provider = "codex-lb"', '', CODEX_LB_TABLE, 'requires_openai_auth = false', ''].join(
      '\n',
    ),
  );
  installCodexHome(repo, fakeHome, 'install-test-provider-auth');
  assert.equal(fs.existsSync(authLink), false, 'no global auth.json to link');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'codex-lb\n');

  // The same provider without the flag needs auth.json again: the marker goes.
  writeOperatorCodexConfig(
    fakeHome,
    ['model_provider = "codex-lb"', '', CODEX_LB_TABLE, ''].join('\n'),
  );
  installCodexHome(repo, fakeHome, 'install-test-provider-auth');
  assert.equal(fs.existsSync(marker), false);
  // A reinstall whose credential bind fails leaves no marker behind either.
  writeOperatorCodexConfig(
    fakeHome,
    ['model_provider = "codex-lb"', '', CODEX_LB_TABLE, 'requires_openai_auth = false', ''].join(
      '\n',
    ),
  );
  installCodexHome(repo, fakeHome, 'install-test-provider-auth');
  assert.equal(fs.existsSync(marker), true);
  fs.writeFileSync(
    path.join(fakeHome, 'provider-accounts.json'),
    JSON.stringify({
      version: 1,
      accounts: {
        'codex-gone': { provider: 'codex', authPath: path.join(fakeHome, 'gone', 'auth.json') },
      },
    }),
  );
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [
        INSTALLER,
        '--runner',
        'codex',
        '--repo',
        repo,
        '--runtime-dir',
        '.agent',
        '--slot-id',
        'install-test-provider-auth',
        '--account-label',
        'codex-gone',
      ],
      { stdio: 'pipe', env: { ...process.env, HOME: fakeHome, FARMSLOT_HOME: fakeHome } },
    ),
  );
  assert.equal(fs.existsSync(marker), false);
});

test('codex-home config copies a custom provider table that matches model_provider', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-custom-lb-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-custom-'));
  writeOperatorCodexConfig(
    fakeHome,
    [
      'model_provider = "home-lb"',
      '',
      '[model_providers.home-lb]',
      'base_url = "http://127.0.0.1:9/codex"',
      '',
    ].join('\n'),
  );
  const isolated = installCodexHome(repo, fakeHome, 'install-test-custom-lb');
  assert.match(isolated, /^model_provider = "home-lb"$/m);
  assert.match(isolated, /^\[model_providers\.home-lb\]$/m);
  assert.match(isolated, /base_url = "http:\/\/127\.0\.0\.1:9\/codex"/);
});

test('codex-home config does not copy a model_provider with no matching table', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-dangling-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-dangling-'));
  writeOperatorCodexConfig(fakeHome, 'model_provider = "missing-lb"\n');
  const isolated = installCodexHome(repo, fakeHome, 'install-test-dangling');
  assert.doesNotMatch(isolated, /model_provider = "missing-lb"/);
  assert.doesNotMatch(isolated, /\[model_providers\.missing-lb\]/);
});

test('codex-home config copies a quoted provider table name', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-quoted-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-quoted-'));
  writeOperatorCodexConfig(
    fakeHome,
    [
      'model_provider = "home-lb"',
      '',
      '[model_providers."home-lb"]',
      'base_url = "http://127.0.0.1:9/codex"',
      '',
    ].join('\n'),
  );
  const isolated = installCodexHome(repo, fakeHome, 'install-test-quoted');
  assert.match(isolated, /^model_provider = "home-lb"$/m);
  assert.match(isolated, /^\[model_providers\."home-lb"\]$/m);
  assert.match(isolated, /base_url = "http:\/\/127\.0\.0\.1:9\/codex"/);
});

test('codex-home does not copy nested provider tables without the base table', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-nested-only-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-nested-only-'));
  writeOperatorCodexConfig(
    fakeHome,
    [
      'model_provider = "home-lb"',
      '',
      '[model_providers.home-lb.env_http_headers]',
      'Authorization = "NESTED_PROVIDER_TOKEN"',
      '',
    ].join('\n'),
  );
  const isolated = installCodexHome(repo, fakeHome, 'install-test-nested-only');
  assert.doesNotMatch(isolated, /model_provider = "home-lb"/);
  assert.doesNotMatch(isolated, /\[model_providers\.home-lb/);
});

test('codex-home config copies nested provider tables and commented headers', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-nested-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-nested-'));
  writeOperatorCodexConfig(
    fakeHome,
    [
      'model_provider = "home-lb"',
      '',
      '[model_providers.home-lb] # local router',
      'base_url = "http://127.0.0.1:9/codex"',
      '',
      '[model_providers.home-lb.env_http_headers]',
      'Authorization = "NESTED_PROVIDER_TOKEN"',
      '',
    ].join('\n'),
  );
  const isolatedPath = path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml');
  const isolated = installCodexHome(repo, fakeHome, 'install-test-nested');
  assert.match(isolated, /^model_provider = "home-lb"$/m);
  assert.match(isolated, /\[model_providers\.home-lb\]/);
  assert.match(isolated, /\[model_providers\.home-lb\.env_http_headers\]/);
  assert.match(isolated, /Authorization = "NESTED_PROVIDER_TOKEN"/);
  assert.equal(fs.statSync(isolatedPath).mode & 0o777, 0o600);
});

test('codex-home re-install keeps model_provider keys outside the root table', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-profile-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-profile-'));
  writeOperatorCodexConfig(
    fakeHome,
    ['model_provider = "codex-lb"', '', CODEX_LB_TABLE, ''].join('\n'),
  );
  const isolatedPath = path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml');
  installCodexHome(repo, fakeHome, 'install-test-profile');
  fs.appendFileSync(
    isolatedPath,
    [
      '',
      '[model_providers.profile-only]',
      'base_url = "http://127.0.0.1:9/profile"',
      '',
      '[profiles.keep]',
      'model_provider = "keep-me"',
      '',
    ].join('\n'),
  );
  const isolated = installCodexHome(repo, fakeHome, 'install-test-profile');
  assert.match(isolated, /\[profiles\.keep\]/);
  assert.match(isolated, /model_provider = "keep-me"/);
  assert.match(isolated, /\[model_providers\.profile-only\]/);
  assert.match(isolated, /base_url = "http:\/\/127\.0\.0\.1:9\/profile"/);
});

test('codex-home re-install does not strip a quoted provider whose id only shares a prefix', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-prefix-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-prefix-'));
  writeOperatorCodexConfig(
    fakeHome,
    ['model_provider = "foo"', '', '[model_providers.foo]', 'base_url = "http://foo"', ''].join(
      '\n',
    ),
  );
  const isolatedPath = path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml');
  installCodexHome(repo, fakeHome, 'install-test-prefix');
  fs.appendFileSync(
    isolatedPath,
    [
      '',
      '[model_providers."foo.bar"]',
      'base_url = "http://foo-bar"',
      '',
      '[profiles.keep]',
      'model_provider = "foo.bar"',
      '',
    ].join('\n'),
  );
  const isolated = installCodexHome(repo, fakeHome, 'install-test-prefix');
  assert.match(isolated, /\[model_providers\."foo\.bar"\]/);
  assert.match(isolated, /base_url = "http:\/\/foo-bar"/);
});

test('codex-home routing keeps leftover isolated root keys out of the provider table', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-root-keys-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-root-'));
  writeOperatorCodexConfig(
    fakeHome,
    ['model_provider = "codex-lb"', '', CODEX_LB_TABLE, ''].join('\n'),
  );
  const isolatedPath = path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml');
  installCodexHome(repo, fakeHome, 'install-test-root-keys');
  fs.writeFileSync(isolatedPath, `model = "keep-root"\n${fs.readFileSync(isolatedPath, 'utf8')}`);
  const isolated = installCodexHome(repo, fakeHome, 'install-test-root-keys');
  const providerTable = isolated.search(/^\[model_providers\.codex-lb\]/m);
  const keepRoot = isolated.search(/^model = "keep-root"$/m);
  assert.ok(keepRoot >= 0);
  assert.ok(providerTable >= 0);
  assert.ok(keepRoot < providerTable);
});

test('codex-home inject replaces an unmarked root provider key and keeps its table', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-replace-root-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-replace-root-'));
  writeOperatorCodexConfig(
    fakeHome,
    ['model_provider = "codex-lb"', '', CODEX_LB_TABLE, ''].join('\n'),
  );
  const isolatedPath = path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml');
  fs.mkdirSync(path.dirname(isolatedPath), { recursive: true });
  fs.writeFileSync(
    isolatedPath,
    ['model_provider = "mine"', '', '[model_providers.mine]', 'base_url = "http://mine"', ''].join(
      '\n',
    ),
  );
  const isolated = installCodexHome(repo, fakeHome, 'install-test-replace-root');
  assert.match(isolated, /^model_provider = "codex-lb"$/m);
  assert.equal([...isolated.matchAll(/^model_provider\s*=/gm)].length, 1);
  assert.match(isolated, /\[model_providers\.mine\]/);
  assert.match(isolated, /\[model_providers\.codex-lb\]/);
});

test('codex-home re-install keeps unmarked isolated routing when operator has none', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-unmarked-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-unmarked-'));
  writeOperatorCodexConfig(fakeHome, 'model = "gpt-5.6-sol"\n');
  const isolatedPath = path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml');
  fs.mkdirSync(path.dirname(isolatedPath), { recursive: true });
  fs.writeFileSync(
    isolatedPath,
    ['model_provider = "mine"', '', '[model_providers.mine]', 'base_url = "http://mine"', ''].join(
      '\n',
    ),
  );
  const isolated = installCodexHome(repo, fakeHome, 'install-test-unmarked');
  assert.match(isolated, /model_provider = "mine"/);
  assert.match(isolated, /\[model_providers\.mine\]/);
});

test('codex-home ignores a farmslot ownership stamp inside a root multiline string', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-stamp-multiline-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-stamp-multiline-'));
  writeOperatorCodexConfig(fakeHome, 'model = "gpt-5.6-sol"\n');
  const isolatedPath = path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml');
  fs.mkdirSync(path.dirname(isolatedPath), { recursive: true });
  fs.writeFileSync(
    isolatedPath,
    [
      'developer_instructions = """',
      '# farmslot-managed-model-provider = "mine"',
      '"""',
      'model_provider = "mine"',
      '',
      '[model_providers.mine]',
      'base_url = "http://mine"',
      '',
    ].join('\n'),
  );
  const isolated = installCodexHome(repo, fakeHome, 'install-test-stamp-multiline');
  assert.match(isolated, /^model_provider = "mine"$/m);
  assert.match(isolated, /^\[model_providers\.mine\]$/m);
  assert.match(
    isolated,
    /developer_instructions = """\n# farmslot-managed-model-provider = "mine"\n"""/,
  );
  assert.doesNotMatch(
    isolated,
    /^model_provider = "mine"\n# farmslot-managed-model-provider = "mine"$/m,
  );
});

test('codex-home config refreshes operator routing on re-install and drops it when gone', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-refresh-'));
  const fakeHome = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-home-refresh-'));
  writeOperatorCodexConfig(
    fakeHome,
    ['model_provider = "codex-lb"', '', CODEX_LB_TABLE, ''].join('\n'),
  );
  installCodexHome(repo, fakeHome, 'install-test-refresh');
  writeOperatorCodexConfig(
    fakeHome,
    [
      'model_provider = "codex-lb"',
      '',
      '[model_providers.codex-lb]',
      'base_url = "http://127.0.0.1:2455/v2"',
      '',
    ].join('\n'),
  );
  let isolated = installCodexHome(repo, fakeHome, 'install-test-refresh');
  assert.match(isolated, /base_url = "http:\/\/127\.0\.0\.1:2455\/v2"/);
  assert.doesNotMatch(isolated, /2455\/backend-api\/codex/);
  writeOperatorCodexConfig(fakeHome, 'model = "gpt-5.6-sol"\n');
  isolated = installCodexHome(repo, fakeHome, 'install-test-refresh');
  assert.doesNotMatch(isolated, /model_provider = "codex-lb"/);
  assert.doesNotMatch(isolated, /farmslot-managed-model-provider/);
  assert.doesNotMatch(isolated, /\[model_providers\.codex-lb\]/);
});

test('codex install is idempotent for isolated codex-home config.toml', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-codex-idempotent-'));
  fs.mkdirSync(path.join(runnerRuntimeDir(repo), 'codex-home'), { recursive: true });
  fs.writeFileSync(
    path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml'),
    '[features]\nhooks = false\ncustom_flag = true\n\n[tui.model_availability_nux]\n"gpt-5.5" = 1\n\n[features]\nhooks = true\n\n[features]\nhooks = true\n',
  );

  for (let i = 0; i < 2; i += 1) {
    execFileSync(
      process.execPath,
      [
        INSTALLER,
        '--runner',
        'codex',
        '--repo',
        repo,
        '--runtime-dir',
        '.agent',
        '--slot-id',
        'install-test-codex-idempotent',
      ],
      { stdio: 'pipe' },
    );
  }

  const homeContent = fs.readFileSync(
    path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml'),
    'utf8',
  );
  assert.equal((homeContent.match(/^\[features\]/gm) || []).length, 1);
  assert.match(homeContent, /hooks = true/);
  assert.match(homeContent, /custom_flag = true/);
  assert.equal((homeContent.match(/^\[projects\./gm) || []).length, 1);
  assert.match(homeContent, /\[tui\.model_availability_nux\]/);
});

test('codex install preserves multiline arrays inside the features section', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-codex-array-'));
  fs.mkdirSync(path.join(runnerRuntimeDir(repo), 'codex-home'), { recursive: true });
  fs.writeFileSync(
    path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml'),
    '[features]\nexperimental = [\n  "alpha",\n  "beta",\n]\nhooks = false\n\n[operator]\nname = "arthur"\n',
  );

  installToTempDir('codex', repo);

  const content = fs.readFileSync(
    path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml'),
    'utf8',
  );
  assert.match(content, /experimental = \[\n {2}"alpha",\n {2}"beta",\n\]/);
  assert.match(content, /hooks = true/);
  assert.match(content, /\[operator\]\nname = "arthur"/);
});

test('codex install does not treat nested multiline array values as TOML sections', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-codex-nested-array-'));
  fs.mkdirSync(path.join(runnerRuntimeDir(repo), 'codex-home'), { recursive: true });
  fs.writeFileSync(
    path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml'),
    '[features]\nmodels = [\n  ["alpha"],\n  ["beta"]\n]\nhooks = false\n\n[operator]\nname = "arthur"\n',
  );

  installToTempDir('codex', repo);

  const content = fs.readFileSync(
    path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml'),
    'utf8',
  );
  assert.match(content, /models = \[\n {2}\["alpha"\],\n {2}\["beta"\]\n\]/);
  assert.match(content, /hooks = true/);
  assert.match(content, /\[operator\]\nname = "arthur"/);
});

test('codex install is idempotent when multiline strings contain section-like text', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-codex-string-'));
  fs.mkdirSync(path.join(runnerRuntimeDir(repo), 'codex-home'), { recursive: true });
  const configPath = path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml');
  fs.writeFileSync(
    configPath,
    '[operator]\nnotes = """\n[features]\n[not-a-section]\n"""\n\n[features]\n# first copy\nhooks = false\n\n[features]\n# second copy\ncustom_flag = true\n',
  );

  installToTempDir('codex', repo);
  installToTempDir('codex', repo);

  const content = fs.readFileSync(configPath, 'utf8');
  assert.equal((content.match(/^\[features\]/gm) || []).length, 2);
  assert.match(content, /notes = """\n\[features\]\n\[not-a-section\]\n"""/);
  assert.match(content, /# first copy/);
  assert.match(content, /# second copy/);
  assert.match(content, /hooks = true/);
  assert.match(content, /custom_flag = true/);
});

test('codex install handles multiline string closers with trailing quote content', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-codex-string-closer-'));
  fs.mkdirSync(path.join(runnerRuntimeDir(repo), 'codex-home'), { recursive: true });
  const configPath = path.join(runnerRuntimeDir(repo), 'codex-home', 'config.toml');
  fs.writeFileSync(
    configPath,
    "[operator]\nmodels = [\n  \"\"\"foo\"\"\"\",\n  '''bar'''''\n]\n\n[features]\nhooks = false\n",
  );

  installToTempDir('codex', repo);
  installToTempDir('codex', repo);

  const content = fs.readFileSync(configPath, 'utf8');
  assert.equal((content.match(/^\[features\]/gm) || []).length, 1);
  assert.equal((content.match(/^\[projects\./gm) || []).length, 1);
  assert.match(content, /hooks = true/);
});

test('codex install rebinds auth.json symlink from account A to B without touching source files', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-auth-rebind-'));
  const accountA = path.join(repo, 'accounts', 'a', 'auth.json');
  const accountB = path.join(repo, 'accounts', 'b', 'auth.json');
  fs.mkdirSync(path.dirname(accountA), { recursive: true });
  fs.mkdirSync(path.dirname(accountB), { recursive: true });
  const contentA = '{"account":"A","token":"aaa"}';
  const contentB = '{"account":"B","token":"bbb"}';
  fs.writeFileSync(accountA, contentA);
  fs.writeFileSync(accountB, contentB);

  const runInstall = (authSource) => {
    execFileSync(
      process.execPath,
      [
        INSTALLER,
        '--runner',
        'codex',
        '--repo',
        repo,
        '--runtime-dir',
        '.agent',
        '--slot-id',
        'install-test-rebind',
        '--auth-source',
        authSource,
      ],
      { stdio: 'pipe' },
    );
  };

  runInstall(accountA);
  const destAuth = path.join(runnerRuntimeDir(repo), 'codex-home', 'auth.json');
  assert.ok(fs.lstatSync(destAuth).isSymbolicLink());
  assert.equal(path.resolve(fs.readlinkSync(destAuth)), path.resolve(accountA));

  runInstall(accountB);
  assert.ok(fs.lstatSync(destAuth).isSymbolicLink());
  assert.equal(path.resolve(fs.readlinkSync(destAuth)), path.resolve(accountB));
  assert.equal(fs.readFileSync(accountA, 'utf8'), contentA);
  assert.equal(fs.readFileSync(accountB, 'utf8'), contentB);
});

test('codex install relinks a dangling auth.json symlink', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-dangling-'));
  const realAuth = path.join(repo, 'accounts', 'real', 'auth.json');
  fs.mkdirSync(path.dirname(realAuth), { recursive: true });
  fs.writeFileSync(realAuth, '{"ok":true}');
  const codexHome = path.join(runnerRuntimeDir(repo), 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const destAuth = path.join(codexHome, 'auth.json');
  fs.symlinkSync(path.join(repo, 'accounts', 'missing', 'auth.json'), destAuth);

  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'codex',
      '--repo',
      repo,
      '--runtime-dir',
      '.agent',
      '--slot-id',
      'install-test-dangling',
      '--auth-source',
      realAuth,
    ],
    { stdio: 'pipe' },
  );

  assert.ok(fs.lstatSync(destAuth).isSymbolicLink());
  assert.equal(path.resolve(fs.readlinkSync(destAuth)), path.resolve(realAuth));
});

test('codex install refuses to unlink a regular auth.json file', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-regular-auth-'));
  const realAuth = path.join(repo, 'accounts', 'real', 'auth.json');
  fs.mkdirSync(path.dirname(realAuth), { recursive: true });
  fs.writeFileSync(realAuth, '{"ok":true}');
  const codexHome = path.join(runnerRuntimeDir(repo), 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const destAuth = path.join(codexHome, 'auth.json');
  const regular = '{"placed-by-operator":true}';
  fs.writeFileSync(destAuth, regular);

  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          INSTALLER,
          '--runner',
          'codex',
          '--repo',
          repo,
          '--runtime-dir',
          '.agent',
          '--slot-id',
          'install-test-regular',
          '--auth-source',
          realAuth,
        ],
        { stdio: 'pipe' },
      ),
    /real file, not a symlink/,
  );
  assert.equal(fs.readFileSync(destAuth, 'utf8'), regular);
  assert.ok(!fs.lstatSync(destAuth).isSymbolicLink());
});

test('codex install resolves --account-label from FARMSLOT_HOME on this host', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-label-'));
  const home = temporaryDirectory(path.join(os.tmpdir(), 'farmslot-home-label-'));
  const authA = path.join(home, 'accounts', 'a', 'auth.json');
  const authB = path.join(home, 'accounts', 'b', 'auth.json');
  fs.mkdirSync(path.dirname(authA), { recursive: true });
  fs.mkdirSync(path.dirname(authB), { recursive: true });
  fs.writeFileSync(authA, '{"a":1}');
  fs.writeFileSync(authB, '{"b":1}');
  fs.writeFileSync(
    path.join(home, 'provider-accounts.json'),
    JSON.stringify({
      version: 1,
      accounts: {
        'codex-a': { provider: 'codex', authPath: authA },
        'codex-b': { provider: 'codex', authPath: authB },
      },
    }),
  );

  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'codex',
      '--repo',
      repo,
      '--runtime-dir',
      '.agent',
      '--slot-id',
      'slot-label',
      '--account-label',
      'codex-b',
    ],
    {
      stdio: 'pipe',
      env: { ...process.env, FARMSLOT_HOME: home },
    },
  );

  const destAuth = path.join(runnerRuntimeDir(repo), 'codex-home', 'auth.json');
  assert.ok(fs.lstatSync(destAuth).isSymbolicLink());
  assert.equal(path.resolve(fs.readlinkSync(destAuth)), path.resolve(authB));
});

test('codex install uses node active profile when no label/binding', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-active-'));
  const home = temporaryDirectory(path.join(os.tmpdir(), 'farmslot-home-active-'));
  const authB = path.join(home, 'accounts', 'b', 'auth.json');
  fs.mkdirSync(path.dirname(authB), { recursive: true });
  fs.writeFileSync(authB, '{"b":1}');
  fs.writeFileSync(
    path.join(home, 'provider-accounts.json'),
    JSON.stringify({
      version: 1,
      accounts: {
        'codex-b': { provider: 'codex', authPath: authB },
      },
    }),
  );
  fs.writeFileSync(
    path.join(home, 'active-provider-accounts.json'),
    JSON.stringify({ version: 1, profiles: { codex: 'codex-b' } }),
  );

  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'codex',
      '--repo',
      repo,
      '--runtime-dir',
      '.agent',
      '--slot-id',
      'slot-active',
    ],
    {
      stdio: 'pipe',
      env: { ...process.env, FARMSLOT_HOME: home },
    },
  );

  const destAuth = path.join(runnerRuntimeDir(repo), 'codex-home', 'auth.json');
  assert.equal(path.resolve(fs.readlinkSync(destAuth)), path.resolve(authB));
});

test('codex install fails closed when bound account auth path is missing', () => {
  const repo = temporaryDirectory(path.join(os.tmpdir(), 'obs-install-missing-'));
  const home = temporaryDirectory(path.join(os.tmpdir(), 'farmslot-home-missing-'));
  const missingAuth = path.join(home, 'accounts', 'gone', 'auth.json');
  fs.writeFileSync(
    path.join(home, 'provider-accounts.json'),
    JSON.stringify({
      version: 1,
      accounts: {
        'codex-gone': { provider: 'codex', authPath: missingAuth },
      },
    }),
  );

  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          INSTALLER,
          '--runner',
          'codex',
          '--repo',
          repo,
          '--runtime-dir',
          '.agent',
          '--slot-id',
          'slot-missing',
          '--account-label',
          'codex-gone',
        ],
        {
          stdio: 'pipe',
          env: { ...process.env, FARMSLOT_HOME: home },
        },
      ),
    /auth missing|refusing silent bind/,
  );
});

test('pi install copies the Farmslot observability extension into the slot runtime dir', async () => {
  const home = temporaryDirectory(path.join(os.tmpdir(), 'pi-install-home-'));
  const { repo, obsDir } = installToTempDir('pi', undefined, { HOME: home });
  assert.equal(fs.existsSync(path.join(obsDir, 'bin', 'pi-farmslot-observability.ts')), true);
  assert.equal(fs.existsSync(path.join(obsDir, 'bin', 'pi-farmslot-hook-writer.mjs')), true);
  assert.equal(fs.existsSync(path.join(obsDir, 'bin', 'pi-farmslot-providers.mjs')), true);
  // The extension imports the image cap; it cannot load without it.
  assert.equal(fs.existsSync(path.join(obsDir, 'bin', 'pi-image-cap.mjs')), true);
  assert.equal(fs.existsSync(path.join(obsDir, 'bin', 'litellm-model-info.mjs')), true);
  const installed = await import(
    new URL('file://' + path.join(obsDir, 'bin', 'pi-farmslot-providers.mjs'))
  );
  const [provider] = await installed.resolvePiProviderCatalog(
    { FARMSLOT_PI_OLLAMA: '0', LITELLM_URL: 'http://fixture.invalid' },
    {
      fetchImpl: async (url) => ({
        ok: true,
        json: async () => ({
          data: String(url).endsWith('/model/info')
            ? [{ model_name: 'fixture', model_info: { input_cost_per_token: 0.000002 } }]
            : [{ id: 'fixture' }],
        }),
      }),
    },
  );
  assert.equal(provider.models[0].cost.input, 2);

  assert.equal(fs.existsSync(path.join(obsDir, 'bin', 'pi-farmslot-task.mjs')), true);
  const manifest = JSON.parse(fs.readFileSync(path.join(obsDir, 'install.json'), 'utf8'));
  assert.equal(manifest.runner, 'pi');
  assert.equal(manifest.xaiSeed, 'no-grok-xai');
  assert.equal(fs.existsSync(path.join(repo, '.observability')), false);
});

test('pi install continues when Grok auth.json is unreadable', () => {
  const home = temporaryDirectory(path.join(os.tmpdir(), 'pi-bad-grok-'));
  const grokDir = path.join(home, '.grok');
  fs.mkdirSync(grokDir, { recursive: true });
  fs.writeFileSync(path.join(grokDir, 'auth.json'), '{not-json');
  const { obsDir } = installToTempDir('pi', undefined, { HOME: home, GROK_HOME: grokDir });
  const manifest = JSON.parse(fs.readFileSync(path.join(obsDir, 'install.json'), 'utf8'));
  assert.equal(manifest.runner, 'pi');
  assert.equal(manifest.xaiSeed, 'no-grok-xai');
  assert.equal(fs.existsSync(path.join(obsDir, 'bin', 'pi-farmslot-observability.ts')), true);
});

test('pi install seeds PI xAI oauth from Grok CLI when PI has none', () => {
  const home = temporaryDirectory(path.join(os.tmpdir(), 'pi-seed-home-'));
  const grokDir = path.join(home, '.grok');
  fs.mkdirSync(grokDir, { recursive: true });
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + 3600,
      client_id: 'b1a00492-073a-47ea-816f-4c329264a828',
    }),
  ).toString('base64url');
  const access = `${header}.${payload}.sig`;
  fs.writeFileSync(
    path.join(grokDir, 'auth.json'),
    `${JSON.stringify({
      'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828': {
        key: access,
        refresh_token: 'refresh-token',
        auth_mode: 'oidc',
      },
    })}\n`,
  );
  const { obsDir } = installToTempDir('pi', undefined, { HOME: home, GROK_HOME: grokDir });
  const manifest = JSON.parse(fs.readFileSync(path.join(obsDir, 'install.json'), 'utf8'));
  assert.equal(manifest.xaiSeed, 'grok-cli');
  const piAuth = JSON.parse(fs.readFileSync(path.join(home, '.pi/agent/auth.json'), 'utf8'));
  assert.equal(piAuth.xai.type, 'oauth');
  assert.equal(piAuth.xai.refresh, 'refresh-token');
  assert.equal(typeof piAuth.xai.expires, 'number');
});

test('cursor launch setup disables commit attribution and preserves unrelated settings', (t) => {
  const home = temporaryDirectory(path.join(os.tmpdir(), 'cursor-attribution-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const location of ['home', 'xdg', 'override']) {
    const dir = path.join(home, location);
    const configDir =
      location === 'xdg'
        ? path.join(dir, 'cursor')
        : location === 'home'
          ? path.join(dir, '.cursor')
          : dir;
    const configPath = path.join(configDir, 'cli-config.json');
    fs.mkdirSync(configDir, { recursive: true });
    const original = {
      version: 1,
      editor: { vimMode: true },
      permissions: { allow: ['Shell(git)'], deny: [] },
      attribution: { attributeCommitsToAgent: true, attributePRsToAgent: true },
      authInfo: { email: 'fixture@example.test' },
    };
    fs.writeFileSync(configPath, JSON.stringify(original));
    const env = {
      HOME: dir,
      CURSOR_CONFIG_DIR: location === 'override' ? dir : '',
      XDG_CONFIG_HOME: location === 'xdg' ? dir : '',
    };
    installToTempDir('cursor', home, env);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), {
      ...original,
      attribution: { ...original.attribution, attributeCommitsToAgent: false },
    });
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    const first = fs.readFileSync(configPath, 'utf8');
    installToTempDir('cursor', home, env);
    assert.equal(fs.readFileSync(configPath, 'utf8'), first);
  }
});

test('cursor launch setup creates missing config and refuses malformed config', (t) => {
  const dir = temporaryDirectory(path.join(os.tmpdir(), 'cursor-attribution-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, CURSOR_CONFIG_DIR: dir, XDG_CONFIG_HOME: '' };
  const config = path.join(dir, 'cli-config.json');
  installToTempDir('cursor', dir, env);
  assert.equal(
    JSON.parse(fs.readFileSync(config, 'utf8')).attribution.attributeCommitsToAgent,
    false,
  );
  fs.writeFileSync(config, '{invalid');
  assert.throws(() => installToTempDir('cursor', dir, env));
  assert.equal(fs.readFileSync(config, 'utf8'), '{invalid');
});

test('installer expands an explicit home runtime on the execution host without checkout files', () => {
  const scratch = temporaryDirectory(path.join(os.tmpdir(), 'obs-home-runtime-'));
  const repo = path.join(scratch, 'product');
  const home = path.join(scratch, 'home');
  fs.mkdirSync(repo);
  fs.mkdirSync(home);
  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'claude',
      '--repo',
      repo,
      '--runtime-dir',
      '~/runner-state',
      '--slot-id',
      'home-runtime',
    ],
    { cwd: repo, env: { ...process.env, HOME: home }, stdio: 'pipe' },
  );
  const obs = path.join(home, 'runner-state/.observability');
  assert.ok(fs.existsSync(path.join(obs, 'claude-settings.json')));
  assert.equal(fs.existsSync(path.join(repo, '~')), false);
  assert.deepEqual(fs.readdirSync(repo), []);
  const settings = JSON.parse(fs.readFileSync(path.join(obs, 'claude-settings.json'), 'utf8'));
  assert.ok(settings.hooks.UserPromptSubmit[0].hooks[0].command.includes(obs));
});

test('private native runtime install leaves the primary checkout observations alone', () => {
  const scratch = temporaryDirectory(path.join(os.tmpdir(), 'obs-native-isolation-'));
  const repo = path.join(scratch, 'product');
  const primary = path.join(repo, '.agent/.observability');
  fs.mkdirSync(primary, { recursive: true });
  fs.writeFileSync(path.join(primary, 'hooks.jsonl'), 'primary');
  fs.symlinkSync(primary, path.join(repo, '.observability'));
  installToTempDir('claude', repo);
  // The primary install moves the observations out and leaves no link (ADR-032 Amendment 1).
  const compat = path.join(repo, '.observability');
  assert.equal(fs.lstatSync(compat, { throwIfNoEntry: false }), undefined);
  const primaryExternal = path.join(runnerRuntimeDir(repo), '.observability');
  const native = path.join(scratch, 'private-native');
  execFileSync(
    process.execPath,
    [
      INSTALLER,
      '--runner',
      'claude',
      '--repo',
      repo,
      '--runtime-dir',
      native,
      '--slot-id',
      'private-native',
    ],
    { stdio: 'pipe' },
  );
  assert.equal(fs.lstatSync(compat, { throwIfNoEntry: false }), undefined);
  assert.equal(fs.readFileSync(path.join(primaryExternal, 'hooks.jsonl'), 'utf8'), 'primary');
  assert.ok(fs.existsSync(path.join(native, '.observability/claude-settings.json')));
});

test('worker prompt hooks cap inherited commands without changing global settings', () => {
  const userRoot = temporaryDirectory(path.join(os.tmpdir(), 'obs-user-prompt-'));
  const globalSettings = path.join(userRoot, 'settings.json');
  const original = JSON.stringify({
    env: { PRIVATE_FIXTURE: 'not-for-worker-copy' },
    hooks: {
      UserPromptSubmit: [
        {
          matcher: '',
          hooks: [
            { type: 'command', command: 'status-hook prompt' },
            { type: 'command', command: 'short-hook', timeout: 1 },
            { type: 'prompt', prompt: 'leave inherited prompt settings alone' },
          ],
        },
      ],
    },
  });
  fs.writeFileSync(globalSettings, original);
  const env = { CLAUDE_CONFIG_DIR: userRoot };
  const { claudeSettingsPath } = installToTempDir('claude', undefined, env);
  const read = () => JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  const first = read();
  assert.equal(fs.readFileSync(globalSettings, 'utf8'), original);
  const inherited = first.hooks.UserPromptSubmit.flatMap((entry) => entry.hooks).filter(
    (hook) => hook.statusMessage,
  );
  assert.equal(inherited.length, 2);
  assert.equal(inherited.find((hook) => hook.command === 'status-hook prompt').timeout, 5);
  assert.equal(inherited.find((hook) => hook.command === 'short-hook').timeout, 1);
  assert.equal(first.env, undefined);
  assert.equal(fs.statSync(claudeSettingsPath).mode & 0o777, 0o600);
});

test('worker settings carry only a bypass-permissions answer the operator gave', () => {
  const userRoot = temporaryDirectory(path.join(os.tmpdir(), 'obs-user-bypass-'));
  const globalSettings = path.join(userRoot, 'settings.json');
  const env = { CLAUDE_CONFIG_DIR: userRoot };
  fs.writeFileSync(globalSettings, '{"skipDangerousModePermissionPrompt":true}');
  const { repo, claudeSettingsPath } = installToTempDir('claude', undefined, env);
  const answer = () =>
    JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')).skipDangerousModePermissionPrompt;
  assert.equal(answer(), true);
  fs.writeFileSync(globalSettings, '{"skipDangerousModePermissionPrompt":false}');
  installToTempDir('claude', repo, env);
  assert.equal(answer(), undefined);
});

test('only a blind review trial leaves the operator instructions out of worker settings', () => {
  const home = temporaryDirectory(path.join(os.tmpdir(), 'obs-user-instructions-'));
  const env = { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR);
  const hooks = { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'house-rules' }] }] };
  fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ hooks }));
  const { repo, claudeSettingsPath } = installToTempDir('claude', undefined, env);
  const settings = () => fs.readFileSync(claudeSettingsPath, 'utf8');
  assert.match(settings(), /house-rules/);
  assert.equal(JSON.parse(settings()).claudeMdExcludes, undefined);
  installToTempDir('claude', repo, { ...env, FARMSLOT_BLIND_NO_SKILLS: '1' });
  assert.doesNotMatch(settings(), /house-rules/);
  assert.deepEqual(JSON.parse(settings()).claudeMdExcludes, [
    path.join(home, '.claude/CLAUDE.md'),
    path.join(home, '.claude/rules/**'),
  ]);
  installToTempDir('claude', repo, { ...env, FARMSLOT_BLIND_NO_SKILLS: '' });
  assert.match(settings(), /house-rules/);
  assert.equal(JSON.parse(settings()).claudeMdExcludes, undefined);
});

test('worker prompt hooks replace owned copies on reinstall', () => {
  const userRoot = temporaryDirectory(path.join(os.tmpdir(), 'obs-user-prompt-reinstall-'));
  const globalSettings = path.join(userRoot, 'settings.json');
  const original = JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'status-hook' }] }] },
  });
  fs.writeFileSync(globalSettings, original);
  const env = { CLAUDE_CONFIG_DIR: userRoot };
  const { repo, claudeSettingsPath } = installToTempDir('claude', undefined, env);
  const first = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  installToTempDir('claude', repo, env);
  assert.deepEqual(JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')), first);
  assert.equal(fs.readFileSync(globalSettings, 'utf8'), original);
});

test('worker prompt hooks remove copies deleted from global settings', () => {
  const { repo, claudeSettingsPath } = installToTempDir('claude');
  const settings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  settings.hooks.UserPromptSubmit.push({
    hooks: [
      {
        type: 'command',
        command: 'removed-hook',
        timeout: 5,
        statusMessage: 'Farmslot prompt hook (5s timeout)',
      },
    ],
  });
  fs.writeFileSync(claudeSettingsPath, JSON.stringify(settings));
  installToTempDir('claude', repo);
  assert.equal(
    JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')).hooks.UserPromptSubmit.flatMap(
      (entry) => entry.hooks,
    ).length,
    1,
  );
});

test('generated farm hooks keep five-second deadlines and log I/O failures without blocking', () => {
  const { obsDir, hookPath, claudeSettingsPath } = installToTempDir('claude');
  const settings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  for (const entries of Object.values(settings.hooks)) {
    for (const entry of entries) for (const hook of entry.hooks) assert.equal(hook.timeout, 5);
  }
  const invalid = path.join(obsDir, 'not-a-directory');
  fs.writeFileSync(invalid, 'fixture');
  const result = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit' }),
    env: { ...process.env, FARMSLOT_OBS_DIR: invalid },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /\[farmslot-observability\] hook failed open:/);
});

test('hook snapshots retain tool progress through notifications', () => {
  const { hookPath, obsDir } = installToTempDir('claude');
  const snapshot = () =>
    JSON.parse(fs.readFileSync(path.join(obsDir, 'sessions', 'progress.json'), 'utf8'));
  runHook(hookPath, obsDir, {
    hook_event_name: 'PreToolUse',
    session_id: 'progress',
    tool_name: 'Bash',
  });
  const started = snapshot().lastToolProgressAt;
  assert.equal(started, snapshot().observedAt);
  runHook(hookPath, obsDir, {
    hook_event_name: 'Notification',
    session_id: 'progress',
    notification_type: 'busy',
  });
  assert.equal(snapshot().lastToolProgressAt, started);
});

test('a new prompt clears the previous tool progress snapshot', () => {
  const { hookPath, obsDir } = installToTempDir('claude');
  const snapshot = () =>
    JSON.parse(fs.readFileSync(path.join(obsDir, 'sessions', 'progress.json'), 'utf8'));
  runHook(hookPath, obsDir, {
    hook_event_name: 'PreToolUse',
    session_id: 'progress',
    tool_name: 'Bash',
  });
  assert.equal(typeof snapshot().lastToolProgressAt, 'number');
  runHook(hookPath, obsDir, { hook_event_name: 'UserPromptSubmit', session_id: 'progress' });
  assert.equal(snapshot().lastToolProgressAt, null);
});
