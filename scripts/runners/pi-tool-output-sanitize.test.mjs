import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { RUNNER_OBSERVABILITY_COPY_FILES } from '../lib/runner-observability-bundle.mjs';

async function checkToolResult(extensionUrl) {
  const assert = (await import('node:assert/strict')).default;
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const root = mkdtempSync(path.join(tmpdir(), 'pi-tool-output-'));
  const events = new Map();
  process.env = {
    PI_CODING_AGENT_DIR: path.join(root, 'agent'),
    FARMSLOT_PI_OLLAMA: '0',
    FARMSLOT_OBS_DIR: root,
    FARMSLOT_HARNESS_PROFILE: 'pi-stock',
  };
  const toolResult = (text) =>
    events.get('tool_result')?.({
      type: 'tool_result',
      toolCallId: 't1',
      toolName: 'bash',
      input: { command: 'head -c 64 bin/fd' },
      content: [{ type: 'text', text }],
      isError: false,
    });
  try {
    const { default: install } = await import(extensionUrl);
    await install({ on: (name, handler) => events.set(name, handler) });
    assert.deepEqual(
      toolResult('--- bin/fd\n__PAGEZERO\u0000\u0000__TEXT\n'),
      { content: [{ type: 'text', text: '--- bin/fd\n__PAGEZERO\\x00\\x00__TEXT\n' }] },
      'NUL bytes become visible escapes',
    );
    assert.deepEqual(
      toolResult('\u0000\u0001\u0002�'.repeat(64)),
      { content: [{ type: 'text', text: '[binary output omitted: 256 chars]' }] },
      'a binary dump becomes a placeholder',
    );
    assert.equal(toolResult('ok\n\tcolumns\r\n'), undefined, 'clean text is untouched');
  } finally {
    await events.get('session_shutdown')?.({});
    rmSync(root, { recursive: true, force: true });
  }
}

function runCheck(extensionPath) {
  const result = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '--eval',
      `await (${checkToolResult.toString()})(${JSON.stringify(pathToFileURL(extensionPath).href)});`,
    ],
    { encoding: 'utf8', timeout: 4500 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

test('the pi observability extension escapes NUL bytes in tool results (checkout layout)', () => {
  runCheck(path.join(repoRoot, 'scripts/runners/pi-farmslot-observability.ts'));
});

test('the installed observability bundle escapes NUL bytes in tool results', (t) => {
  // Same layout the installer writes: `bin/` beside `pi-extension/src/`, no checkout fallback.
  const bundle = mkdtempSync(path.join(tmpdir(), 'pi-obs-bundle-'));
  t.after(() => rmSync(bundle, { recursive: true, force: true }));
  for (const file of RUNNER_OBSERVABILITY_COPY_FILES) {
    mkdirSync(path.dirname(path.join(bundle, file.sourcePath)), { recursive: true });
    copyFileSync(path.join(repoRoot, file.relativePath), path.join(bundle, file.sourcePath));
  }
  // Pi resolves bare imports from its host; the fixture resolves them from this checkout.
  symlinkSync(path.join(repoRoot, 'node_modules'), path.join(bundle, 'node_modules'));
  runCheck(path.join(bundle, 'bin/pi-farmslot-observability.ts'));
});

async function compareSanitizers(runnerUrl, extensionUrl) {
  const assert = (await import('node:assert/strict')).default;
  const runner = await import(runnerUrl);
  const extension = await import(extensionUrl);
  const texts = [
    '',
    'ok\n\tcolumns\r\n',
    '\u001b[31mred\u001b[0m',
    '--- bin/fd\n__PAGEZERO\u0000\u0000__TEXT\n',
    '\u0000\u0001\u0002�'.repeat(64),
    `${'a'.repeat(9)}\u0000`,
    `${'a'.repeat(8)}\u0000�`,
  ];
  for (const text of texts)
    assert.equal(runner.sanitizeToolOutputText(text), extension.sanitizeToolOutputText(text));
  for (const event of [
    { content: [{ type: 'text', text: 'clean' }] },
    {
      content: [{ type: 'image' }, { type: 'text', text: 'x\u0000y' }],
      structuredContent: { a: 1 },
    },
    { content: [{ type: 'text', text: '\u0000'.repeat(8) }] },
  ])
    assert.deepEqual(
      runner.sanitizeToolResultEvent(event),
      extension.sanitizeToolResultEvent(event),
    );
}

test('the runner sanitizer behaves like the standalone pi-extension sanitizer', () => {
  // The standalone extension keeps its own dependency-free copy; both must stay equivalent.
  const url = (file) => JSON.stringify(pathToFileURL(path.join(repoRoot, file)).href);
  const result = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '--eval',
      `await (${compareSanitizers.toString()})(${url('packages/agent-runtime/scripts/pi-tool-output-sanitize.mjs')}, ${url('packages/pi-extension/src/tool-output-sanitize.ts')});`,
    ],
    { encoding: 'utf8', timeout: 4500 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
