import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildPiExtensionArgs,
  currentSubagentDepth,
  isSubagentEnabled,
  PI_EXTENSION_PROFILE,
  PI_EXTENSION_PROFILE_ID,
  PI_EXTENSION_VERSION,
  resolveExtensionEntryPath,
  resolvePiExtensionProfile,
  runPiExtensionCli,
  shellQuoteArg,
} from '../src/index.js';

describe('PI_EXTENSION_PROFILE and capability toggles', () => {
  it('exposes pi-farmslot-v1 metadata with version from package.json and subagent OFF by default', () => {
    const pkgPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'package.json',
    );
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version: string };

    assert.equal(PI_EXTENSION_PROFILE.id, 'pi-farmslot-v1');
    assert.equal(PI_EXTENSION_PROFILE.harnessProfile, PI_EXTENSION_PROFILE_ID);
    assert.equal(PI_EXTENSION_PROFILE.version, pkg.version);
    assert.equal(PI_EXTENSION_VERSION, pkg.version);

    const caps = PI_EXTENSION_PROFILE.capabilities({});
    assert.deepEqual(caps, {
      compactionTaskAnchor: true,
      structuredTaskStatus: true,
      structuredMark: true,
      boundedExploreSubagent: false,
    });

    const profile = resolvePiExtensionProfile({});
    assert.equal(profile.variant, 'pi-farmslot-v1');
    assert.equal(profile.capabilities.boundedExploreSubagent, false);
  });

  it('enables boundedExploreSubagent only when FARMSLOT_PI_SUBAGENT is truthy or flag is set', () => {
    assert.equal(isSubagentEnabled({ FARMSLOT_PI_SUBAGENT: '0' }), false);
    assert.equal(isSubagentEnabled({ FARMSLOT_PI_SUBAGENT: 'false' }), false);
    assert.equal(isSubagentEnabled({ FARMSLOT_PI_SUBAGENT: '1' }), true);
    assert.equal(isSubagentEnabled({ FARMSLOT_PI_SUBAGENT: 'true' }), true);
    assert.equal(isSubagentEnabled({}, true), true);

    const enabledProfile = resolvePiExtensionProfile({ FARMSLOT_PI_SUBAGENT: '1' });
    assert.equal(enabledProfile.id, 'pi-farmslot-v1');
    assert.equal(enabledProfile.variant, 'pi-farmslot-v1+subagent');
    assert.equal(enabledProfile.capabilities.boundedExploreSubagent, true);
  });

  it('forces subagent OFF when recursion depth >= 1', () => {
    assert.equal(currentSubagentDepth({}), 0);
    assert.equal(currentSubagentDepth({ FARMSLOT_PI_SUBAGENT_DEPTH: '1' }), 1);
    assert.equal(
      isSubagentEnabled({ FARMSLOT_PI_SUBAGENT: '1', FARMSLOT_PI_SUBAGENT_DEPTH: '1' }, true),
      false,
    );
  });
});

describe('farmslot-pi-extension CLI helper', () => {
  it('prints path, shell-quoted/JSON per-run args, and JSON profile', () => {
    const fakeRoot = '/tmp/fake pi extension';
    const expectedEntry = resolveExtensionEntryPath(fakeRoot);
    assert.equal(expectedEntry, path.join(fakeRoot, 'dist', 'extension.js'));
    assert.deepEqual(buildPiExtensionArgs({ extensionPath: expectedEntry, subagent: false }), [
      '-e',
      expectedEntry,
    ]);
    assert.deepEqual(buildPiExtensionArgs({ extensionPath: expectedEntry, subagent: true }), [
      '-e',
      expectedEntry,
      '--farmslot-subagent',
    ]);
    assert.equal(shellQuoteArg('/tmp/no-space/ext.js'), '/tmp/no-space/ext.js');
    assert.equal(shellQuoteArg("/tmp/a b'c/ext.js"), "'/tmp/a b'\\''c/ext.js'");

    const run = (argv: string[], env: Record<string, string | undefined> = {}) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = runPiExtensionCli(argv, {
        env,
        packageRoot: fakeRoot,
        io: {
          stdout: (line) => stdout.push(line),
          stderr: (line) => stderr.push(line),
        },
      });
      return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
    };

    const pathRes = run(['path']);
    assert.equal(pathRes.code, 0);
    assert.equal(pathRes.stdout, expectedEntry);

    const argsRes = run(['print-args', '--subagent']);
    assert.equal(argsRes.code, 0);
    assert.equal(argsRes.stdout, `-e '${expectedEntry}' --farmslot-subagent`);

    const jsonArgsRes = run(['print-args', '--subagent', '--json']);
    assert.equal(jsonArgsRes.code, 0);
    assert.deepEqual(JSON.parse(jsonArgsRes.stdout), ['-e', expectedEntry, '--farmslot-subagent']);

    const profileRes = run(['profile', '--json'], { FARMSLOT_PI_SUBAGENT: '1' });
    assert.equal(profileRes.code, 0);
    const parsed = JSON.parse(profileRes.stdout) as { variant: string; id: string };
    assert.equal(parsed.id, 'pi-farmslot-v1');
    assert.equal(parsed.variant, 'pi-farmslot-v1+subagent');

    const dryRunRes = run(['install', '--local', '--dry-run']);
    assert.equal(dryRunRes.code, 0);
    assert.equal(dryRunRes.stdout, `pi install '${fakeRoot}' --local`);

    const unknownRes = run(['bogus']);
    assert.equal(unknownRes.code, 2);
    assert.match(unknownRes.stderr, /Unknown command/);
  });

  it('delegates install to pi binary without shell', () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const code = runPiExtensionCli(['install', '--local'], {
      packageRoot: '/tmp/pkg',
      piBinary: '/usr/local/bin/pi',
      io: { stdout: () => {}, stderr: () => {} },
      execPiInstall: (command, args) => {
        calls.push({ command, args });
        return 0;
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(calls, [
      { command: '/usr/local/bin/pi', args: ['install', '/tmp/pkg', '--local'] },
    ]);
  });
});
