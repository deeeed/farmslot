import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const scriptPath = path.join(repoRoot, 'scripts', 'validate-config.sh');

function withTempRepo(fn) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'farmslot-validate-config-'));
  try {
    mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    mkdirSync(path.join(tmp, 'pool'), { recursive: true });
    mkdirSync(path.join(tmp, 'projects', 'demo-farm'), { recursive: true });
    copyFileSync(scriptPath, path.join(tmp, 'scripts', 'validate-config.sh'));
    symlinkSync(path.join(repoRoot, 'schemas'), path.join(tmp, 'schemas'), 'dir');
    symlinkSync(path.join(repoRoot, 'package.json'), path.join(tmp, 'package.json'));
    symlinkSync(path.join(repoRoot, 'node_modules'), path.join(tmp, 'node_modules'), 'dir');
    return fn(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test('validate-config.sh validates tracked repo pool and project fixtures using Node + Ajv', () => {
  const result = spawnSync(
    'bash',
    [
      scriptPath,
      'pool/example.json',
      'pool/farmslot-demo.json',
      'projects/farmslot-farm/project.json',
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const out = stripVTControlCharacters(result.stdout);
  assert.match(out, /PASS pool\/example\.json/);
  assert.match(out, /PASS pool\/farmslot-demo\.json/);
  assert.match(out, /PASS projects\/farmslot-farm\/project\.json/);
  assert.match(out, /All 3 configs valid/);
});

test('validate-config.sh discovers configs, validates external instance paths, and rejects invalid configs', () => {
  withTempRepo((tmp) => {
    const tmpScript = path.join(tmp, 'scripts', 'validate-config.sh');

    writeFileSync(
      path.join(tmp, 'pool', 'valid.json'),
      JSON.stringify({ machine: 'runner-a', host: 'localhost', ssh_user: 'dev', slots: [] }),
      'utf8',
    );
    writeFileSync(
      path.join(tmp, 'projects', 'demo-farm', 'project.json'),
      JSON.stringify({ name: 'demo-farm' }),
      'utf8',
    );

    // No-arg discovery validates pool/*.json and projects/*/project.json in the repo.
    const discover = spawnSync('bash', [tmpScript], {
      cwd: tmp,
      encoding: 'utf8',
    });
    assert.equal(discover.status, 0, discover.stderr || discover.stdout);
    assert.match(stripVTControlCharacters(discover.stdout), /All 2 configs valid/);

    // External instance paths (e.g. under $FARMSLOT_HOME) match */pool/*.json and */projects/*/project.json.
    const externalHome = mkdtempSync(path.join(os.tmpdir(), 'farmslot-ext-home-'));
    try {
      mkdirSync(path.join(externalHome, 'pool'), { recursive: true });
      mkdirSync(path.join(externalHome, 'projects', 'ext-farm'), { recursive: true });
      const extPool = path.join(externalHome, 'pool', 'host.json');
      const extProject = path.join(externalHome, 'projects', 'ext-farm', 'project.json');
      writeFileSync(
        extPool,
        JSON.stringify({ machine: 'host', host: 'localhost', ssh_user: 'dev', slots: [] }),
        'utf8',
      );
      writeFileSync(extProject, JSON.stringify({ name: 'ext-farm' }), 'utf8');

      const extRes = spawnSync('bash', [tmpScript, extPool, extProject], {
        cwd: tmp,
        encoding: 'utf8',
      });
      assert.equal(extRes.status, 0, extRes.stderr || extRes.stdout);
      assert.match(stripVTControlCharacters(extRes.stdout), /All 2 configs valid/);
    } finally {
      rmSync(externalHome, { recursive: true, force: true });
    }

    // Invalid camelCase sshUser and malformed JSON fail cleanly.
    writeFileSync(
      path.join(tmp, 'pool', 'bad-camel.json'),
      JSON.stringify({ machine: 'runner-b', host: 'localhost', sshUser: 'dev', slots: [] }),
      'utf8',
    );
    writeFileSync(path.join(tmp, 'pool', 'broken.json'), '{not-valid-json', 'utf8');

    const failCamel = spawnSync('bash', [tmpScript, 'pool/bad-camel.json'], {
      cwd: tmp,
      encoding: 'utf8',
    });
    assert.equal(failCamel.status, 1);
    const camelOut = stripVTControlCharacters(failCamel.stdout);
    assert.match(camelOut, /FAIL pool\/bad-camel\.json/);
    assert.match(camelOut, /ssh_user/);
    assert.match(camelOut, /sshUser/);

    const failJson = spawnSync('bash', [tmpScript, 'pool/broken.json'], {
      cwd: tmp,
      encoding: 'utf8',
    });
    assert.equal(failJson.status, 1);
    const jsonOut = stripVTControlCharacters(failJson.stdout);
    assert.match(jsonOut, /FAIL pool\/broken\.json/);
    assert.match(jsonOut, /\(json\):/);
  });
});
