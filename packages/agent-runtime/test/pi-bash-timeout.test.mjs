import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import piBashTimeout, { PI_BASH_TIMEOUT_SECONDS } from '../scripts/pi-bash-timeout.mjs';

function toolCall(toolName, input) {
  const handlers = [];
  piBashTimeout({ on: (type, handler) => type === 'tool_call' && handlers.push(handler) });
  const event = { type: 'tool_call', toolCallId: 't1', toolName, input };
  for (const handler of handlers) handler(event);
  return event.input;
}

test('a Pi bash call without a timeout gets the 600-second default', () => {
  assert.equal(PI_BASH_TIMEOUT_SECONDS, 600);
  assert.deepEqual(toolCall('bash', { command: 'find / -name x' }), {
    command: 'find / -name x',
    timeout: 600,
  });
});

test('an explicit Pi bash timeout, longer or shorter, is kept', () => {
  assert.equal(toolCall('bash', { command: 'yarn test', timeout: 900 }).timeout, 900);
  assert.equal(toolCall('bash', { command: 'true', timeout: 5 }).timeout, 5);
});

test('other Pi tools are left alone', () => {
  assert.deepEqual(toolCall('grep', { pattern: 'x' }), { pattern: 'x' });
});

test('the native stock Pi extension sanitizes tool results before persistence', () => {
  const handlers = new Map();
  piBashTimeout({ on: (type, handler) => handlers.set(type, handler) });
  const structuredContent = { output: 'path\0' };
  const result = handlers.get('tool_result')({
    content: [{ type: 'text', text: 'Tool output with one NUL\0 and a newline\n' }],
    structuredContent,
  });
  assert.deepEqual(result, {
    content: [{ type: 'text', text: 'Tool output with one NUL\\x00 and a newline\n' }],
    structuredContent,
  });
});

// Loads the real extension with FARMSLOT_PI_MAX_IMAGE_REREADS set (or unset) and returns a reader
// that sends a Pi `read` tool_call through every tool_call handler, like Pi's runner does.
function imageReader(maxRereads) {
  const saved = process.env.FARMSLOT_PI_MAX_IMAGE_REREADS;
  if (maxRereads === undefined) delete process.env.FARMSLOT_PI_MAX_IMAGE_REREADS;
  else process.env.FARMSLOT_PI_MAX_IMAGE_REREADS = maxRereads;
  const handlers = new Map();
  try {
    piBashTimeout({
      on: (type, handler) => handlers.set(type, [...(handlers.get(type) ?? []), handler]),
    });
  } finally {
    if (saved === undefined) delete process.env.FARMSLOT_PI_MAX_IMAGE_REREADS;
    else process.env.FARMSLOT_PI_MAX_IMAGE_REREADS = saved;
  }
  const read = (filePath, cwd, toolName = 'read') => {
    const event = { type: 'tool_call', toolCallId: 't1', toolName, input: { path: filePath } };
    for (const handler of handlers.get('tool_call')) {
      const result = handler(event, { cwd });
      if (result?.block) return result;
    }
    return undefined;
  };
  const shutdown = () => handlers.get('session_shutdown').forEach((handler) => handler());
  return { read, shutdown };
}

function withTempDir(run) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'pi-image-reread-'));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readsUntilBlocked(read, filePath, cwd, limit = 20) {
  for (let n = 1; n <= limit; n++) {
    const result = read(filePath, cwd);
    if (result) return { allowed: n - 1, result };
  }
  return { allowed: limit, result: undefined };
}

test('an unchanged image reads 3 times by default and the 4th read is blocked', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'shot.png'), 'png-bytes');
    const { read } = imageReader(undefined);
    const { allowed, result } = readsUntilBlocked(read, 'shot.png', dir);
    assert.equal(allowed, 3);
    assert.equal(result.block, true);
    assert.match(result.reason, /^shot\.png was already read 3 times and has not changed\./);
    assert.match(result.reason, /image cap/);
    assert.match(result.reason, /earlier notes/);
    // Absolute and `@`-prefixed spellings count as the same file.
    assert.equal(read(path.join(dir, 'shot.png'), '/')?.block, true);
    assert.equal(read('@shot.png', dir)?.block, true);
  });
});

test('changing the image on disk resets its read count', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'Evidence.PNG');
    fs.writeFileSync(file, 'v1');
    const { read } = imageReader(undefined);
    assert.equal(readsUntilBlocked(read, file, dir).allowed, 3);
    fs.writeFileSync(file, 'v2-longer');
    assert.equal(readsUntilBlocked(read, file, dir).allowed, 3);
    fs.utimesSync(file, new Date(), new Date(Date.now() + 60_000));
    assert.equal(readsUntilBlocked(read, file, dir).allowed, 3);
  });
});

test('FARMSLOT_PI_MAX_IMAGE_REREADS overrides the limit and invalid values fall back to 3', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'a.jpg'), 'jpg');
    const allowed = (value) => readsUntilBlocked(imageReader(value).read, 'a.jpg', dir).allowed;
    assert.deepEqual(['2', '5'].map(allowed), [2, 5]);
    assert.deepEqual(['0', '-1', '1.5', 'abc', ''].map(allowed), [3, 3, 3, 3, 3]);
  });
});

test('non-image reads, other tools, directories and missing paths are never blocked', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'notes.md'), '# notes');
    fs.writeFileSync(path.join(dir, 'shot.webp'), 'webp');
    fs.mkdirSync(path.join(dir, 'folder.gif'));
    const { read } = imageReader('1');
    for (const target of ['notes.md', 'missing.png', 'folder.gif'])
      assert.equal(readsUntilBlocked(read, target, dir).result, undefined, target);
    for (let n = 0; n < 5; n++) assert.equal(read('shot.webp', dir, 'grep'), undefined);
  });
});

test('session_shutdown clears image read counts', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'shot.gif'), 'gif');
    const { read, shutdown } = imageReader('2');
    assert.equal(readsUntilBlocked(read, 'shot.gif', dir).allowed, 2);
    shutdown();
    assert.equal(readsUntilBlocked(read, 'shot.gif', dir).allowed, 2);
  });
});

test('a symlink to an image shares its read count, a distinct image does not', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'shot.png'), 'png');
    fs.writeFileSync(path.join(dir, 'other.png'), 'png');
    fs.symlinkSync('shot.png', path.join(dir, 'link.png'));
    const { read } = imageReader('2');
    assert.equal(read('shot.png', dir), undefined);
    assert.equal(read('link.png', dir), undefined);
    assert.match(read('link.png', dir)?.reason ?? '', /^link\.png was already read 2 times/);
    assert.equal(read('shot.png', dir)?.block, true);
    assert.equal(readsUntilBlocked(read, 'other.png', dir).allowed, 2);
  });
});

test('a case variant of an image shares its read count on a case-insensitive filesystem', (t) => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'shot.png'), 'png');
    if (!fs.existsSync(path.join(dir, 'SHOT.PNG'))) {
      t.skip('filesystem is case-sensitive');
      return;
    }
    const { read } = imageReader('2');
    assert.equal(read('shot.png', dir), undefined);
    assert.equal(read('SHOT.PNG', dir), undefined);
    assert.equal(read('Shot.Png', dir)?.block, true);
  });
});
