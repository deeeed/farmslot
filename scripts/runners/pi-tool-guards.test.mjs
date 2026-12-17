import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { RUNNER_OBSERVABILITY_COPY_FILES } from '../lib/runner-observability-bundle.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

// Pi keeps every handler registered for an event; `emit` returns the first result, as
// ExtensionRunner.emitToolCall does for a blocking tool_call.
function piHost() {
  const handlers = new Map();
  return {
    on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    emit: (name, event, ctx) => {
      for (const handler of handlers.get(name) ?? []) {
        const result = handler(event, ctx);
        if (result) return result;
      }
      return undefined;
    },
  };
}

function assertRereadBlocked(registerPiToolGuards, t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'pi-tool-guards-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, 'shot.png'), 'not really a png');
  // The proof's own limit, whatever the caller's environment sets.
  const limit = process.env.FARMSLOT_PI_MAX_IMAGE_REREADS;
  process.env.FARMSLOT_PI_MAX_IMAGE_REREADS = '3';
  t.after(() => {
    if (limit === undefined) delete process.env.FARMSLOT_PI_MAX_IMAGE_REREADS;
    else process.env.FARMSLOT_PI_MAX_IMAGE_REREADS = limit;
  });
  const pi = piHost();
  registerPiToolGuards(pi);
  const read = () =>
    pi.emit('tool_call', { toolName: 'read', input: { path: 'shot.png' } }, { cwd });
  for (let count = 1; count <= 3; count += 1) assert.equal(read(), undefined, `read ${count}`);
  const blocked = read();
  assert.equal(blocked?.block, true);
  assert.match(blocked.reason, /shot\.png was already read 3 times and has not changed/);
  const bash = { toolName: 'bash', input: { command: 'ls' } };
  assert.equal(pi.emit('tool_call', bash, { cwd }), undefined);
  assert.equal(bash.input.timeout, 600, 'bash still gets the default timeout');
  const reloaded = piHost();
  registerPiToolGuards(reloaded);
  const reread = reloaded.emit(
    'tool_call',
    { toolName: 'read', input: { path: 'shot.png' } },
    { cwd },
  );
  assert.equal(reread, undefined, 'a reloaded extension starts its own counts');
}

test('terminal Pi blocks re-reading an unchanged image (checkout layout)', async (t) => {
  const { registerPiToolGuards } = await import('./pi-tool-guards.mjs');
  assertRereadBlocked(registerPiToolGuards, t);
});

test('terminal Pi blocks re-reading an unchanged image (installed bundle layout)', async (t) => {
  // Same `bin/` layout the installer writes, with no checkout to fall back to.
  const bundle = mkdtempSync(path.join(tmpdir(), 'pi-tool-guards-bundle-'));
  t.after(() => rmSync(bundle, { recursive: true, force: true }));
  mkdirSync(path.join(bundle, 'bin'));
  for (const file of RUNNER_OBSERVABILITY_COPY_FILES.filter((entry) =>
    entry.sourcePath.startsWith('bin/pi-'),
  ))
    copyFileSync(path.join(repoRoot, file.relativePath), path.join(bundle, file.sourcePath));
  const { registerPiToolGuards } = await import(
    pathToFileURL(path.join(bundle, 'bin/pi-tool-guards.mjs')).href
  );
  assertRereadBlocked(registerPiToolGuards, t);
});
