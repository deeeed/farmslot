#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync } = fs;
const http = require('node:http');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');

function testTextSource() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'recipe-cook-prepare-text-'));
  const repoRoot = path.join(root, 'example-mobile-4');
  mkdirSync(repoRoot, { recursive: true });

  const script = path.resolve(__dirname, '../scripts/prepare-cooking-run.cjs');
  const outputDir = path.join(root, 'out-text');
  const result = spawnSync(
    process.execPath,
    [
      script,
      '--repo-root',
      repoRoot,
      '--source-kind',
      'text',
      '--source-ref',
      'demo-text',
      '--source-text',
      'Investigate reverse position pricing',
      '--output-dir',
      outputDir,
    ],
    {
      encoding: 'utf8',
      cwd: repoRoot,
      env: {
        ...process.env,
        JIRA_API_TOKEN: '',
        JIRA_EMAIL: '',
      },
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), outputDir);
  assert.ok(fs.existsSync(path.join(outputDir, 'TASK.md')));
  assert.ok(fs.existsSync(path.join(outputDir, 'SOURCE-BUNDLE.md')));
  const task = readFileSync(path.join(outputDir, 'TASK.md'), 'utf8');
  assert.match(task, /SOURCE_KIND: text/);
  assert.match(task, /SOURCE_REF: demo-text/);
  const bundle = readFileSync(path.join(outputDir, 'SOURCE-BUNDLE.md'), 'utf8');
  assert.match(bundle, /Source Kind: Text/);
  assert.match(bundle, /Investigate reverse position pricing/);
}

function testFileSource() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'recipe-cook-prepare-file-'));
  const repoRoot = path.join(root, 'example-browser-1');
  mkdirSync(repoRoot, { recursive: true });
  const sourcePath = path.join(root, 'source.txt');
  writeFileSync(sourcePath, 'Fix stale market pricing\n', 'utf8');

  const script = path.resolve(__dirname, '../scripts/prepare-cooking-run.cjs');
  const outputDir = path.join(root, 'out-file');
  const result = spawnSync(
    process.execPath,
    [
      script,
      '--repo-root',
      repoRoot,
      '--source-kind',
      'file',
      '--source-ref',
      sourcePath,
      '--output-dir',
      outputDir,
    ],
    {
      encoding: 'utf8',
      cwd: repoRoot,
      env: {
        ...process.env,
        JIRA_API_TOKEN: '',
        JIRA_EMAIL: '',
      },
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const bundle = readFileSync(path.join(outputDir, 'SOURCE-BUNDLE.md'), 'utf8');
  assert.match(bundle, /Source Kind: File/);
  assert.match(bundle, /Fix stale market pricing/);
}

function testWrapperUsesGenericFixbugTemplate() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'recipe-cook-prepare-example-fixbug-'));
  const repoRoot = path.join(root, 'example-browser-1');
  mkdirSync(repoRoot, { recursive: true });

  const script = path.resolve(__dirname, '../scripts/prepare-cooking-run.cjs');
  const outputDir = path.join(root, 'out-example-fixbug');
  const result = spawnSync(
    process.execPath,
    [
      script,
      '--repo-root',
      repoRoot,
      '--source-kind',
      'text',
      '--source-ref',
      'browser-bug',
      '--source-text',
      'Chart filter reset bug.',
      '--wrapper',
      'example-fixbug',
      '--output-dir',
      outputDir,
    ],
    {
      encoding: 'utf8',
      cwd: repoRoot,
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const task = readFileSync(path.join(outputDir, 'TASK.md'), 'utf8');
  assert.match(task, /# Recipe Cook Task Template/);
  assert.match(task, /WRAPPER: example-fixbug/);
  assert.match(task, /## Acceptance Criteria/);
  assert.match(task, /## Validation Evidence/);
  const meta = JSON.parse(readFileSync(path.join(outputDir, 'run-meta.json'), 'utf8'));
  assert.equal(meta.wrapper, 'example-fixbug');
  assert.match(meta.template_path, /recipe-cook\/references\/TASK\.md$/);
}

function testWrapperUsesGenericReviewTemplate() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'recipe-cook-prepare-example-review-'));
  const repoRoot = path.join(root, 'example-browser-1');
  mkdirSync(repoRoot, { recursive: true });

  const script = path.resolve(__dirname, '../scripts/prepare-cooking-run.cjs');
  const outputDir = path.join(root, 'out-example-review');
  const result = spawnSync(
    process.execPath,
    [
      script,
      '--repo-root',
      repoRoot,
      '--source-kind',
      'text',
      '--source-ref',
      'browser-review',
      '--source-text',
      'Review this browser app PR.',
      '--wrapper',
      'example-review',
      '--output-dir',
      outputDir,
    ],
    {
      encoding: 'utf8',
      cwd: repoRoot,
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const task = readFileSync(path.join(outputDir, 'TASK.md'), 'utf8');
  assert.match(task, /# Recipe Cook Task Template/);
  assert.match(task, /WRAPPER: example-review/);
  assert.match(task, /## Acceptance Criteria/);
  assert.match(task, /## Validation Evidence/);
  const meta = JSON.parse(readFileSync(path.join(outputDir, 'run-meta.json'), 'utf8'));
  assert.equal(meta.wrapper, 'example-review');
  assert.match(meta.template_path, /recipe-cook\/references\/TASK\.md$/);
}

function testJiraFallbackBundleFromUrl() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'recipe-cook-prepare-jira-'));
  const repoRoot = path.join(root, 'example-browser-1');
  mkdirSync(repoRoot, { recursive: true });

  const script = path.resolve(__dirname, '../scripts/prepare-cooking-run.cjs');
  const outputDir = path.join(root, 'out-jira');
  const result = spawnSync(
    process.execPath,
    [
      script,
      '--repo-root',
      repoRoot,
      '--wrapper',
      'example-fixbug',
      '--source-kind',
      'jira',
      '--source-ref',
      'https://jira.example.com/browse/APP-2847',
      '--jira-base-url',
      'https://jira.example.com',
      '--output-dir',
      outputDir,
    ],
    {
      encoding: 'utf8',
      cwd: repoRoot,
      env: {
        ...process.env,
        JIRA_API_TOKEN: '',
        JIRA_EMAIL: '',
      },
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const bundle = readFileSync(path.join(outputDir, 'SOURCE-BUNDLE.md'), 'utf8');
  assert.match(bundle, /Source Kind: Jira/);
  assert.match(bundle, /Source Ref: APP-2847/);
  assert.match(bundle, /Source URL: https:\/\/jira\.example\.com\/browse\/APP-2847/);
  assert.match(bundle, /Jira API fetch unavailable/);
}

async function testJiraCredentialsStayOffCurlArgv() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'recipe-cook-prepare-jira-auth-'));
  const repoRoot = path.join(root, 'example-browser-1');
  const bin = path.join(root, 'bin');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(bin);
  const argvLog = path.join(root, 'curl-argv');
  const realCurl = spawnSync('sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realCurl, 'curl is required');
  // Records what `ps` would show, then runs the real curl with the same stdin.
  writeFileSync(
    path.join(bin, 'curl'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvLog}"\nexec "${realCurl}" "$@"\n`,
    { mode: 0o755 },
  );

  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    response.end('{"key":"APP-2847"}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const script = path.resolve(__dirname, '../scripts/prepare-cooking-run.cjs');
  const run = async (name, token) => {
    const outputDir = path.join(root, name);
    const child = spawn(
      process.execPath,
      [
        script,
        '--repo-root',
        repoRoot,
        '--source-kind',
        'jira',
        '--source-ref',
        'APP-2847',
        '--jira-base-url',
        baseUrl,
        '--output-dir',
        outputDir,
      ],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          NO_PROXY: '127.0.0.1',
          no_proxy: '127.0.0.1',
          JIRA_EMAIL: 'cook@example.com',
          JIRA_API_TOKEN: token,
        },
      },
    );
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const [status] = await once(child, 'close');
    return { status, output, outputDir };
  };

  try {
    const token = 'to"ken\\with\\nescapes#=';
    const fetched = await run('out-auth', token);
    assert.equal(fetched.status, 0, fetched.output);
    assert.deepEqual(requests, [
      {
        url: '/rest/api/3/issue/APP-2847?expand=renderedFields',
        authorization: `Basic ${Buffer.from(`cook@example.com:${token}`).toString('base64')}`,
      },
    ]);
    const bundle = readFileSync(path.join(fetched.outputDir, 'SOURCE-BUNDLE.md'), 'utf8');
    assert.match(bundle, /{"key":"APP-2847"}/);
    assert.deepEqual(readFileSync(argvLog, 'utf8').trim().split('\n'), [
      '-s',
      '--config',
      '-',
      `${baseUrl}/rest/api/3/issue/APP-2847?expand=renderedFields`,
    ]);

    // A line break could add curl options, so nothing is sent. NUL cannot travel in the environment.
    fs.rmSync(argvLog);
    for (const lineBreak of ['\n', '\r']) {
      const refused = await run('out-refused', `secret-head${lineBreak}secret-tail`);
      assert.notEqual(refused.status, 0);
      assert.match(refused.output, /Jira credentials must not contain/);
      assert.doesNotMatch(refused.output, /secret-|cook@example\.com/);
    }
    assert.equal(fs.existsSync(argvLog), false, 'curl never starts');
    assert.equal(requests.length, 1);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  testTextSource();
  testFileSource();
  testWrapperUsesGenericFixbugTemplate();
  testWrapperUsesGenericReviewTemplate();
  testJiraFallbackBundleFromUrl();
  await testJiraCredentialsStayOffCurlArgv();
  process.stdout.write('prepare-cooking-run tests: ok\n');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
