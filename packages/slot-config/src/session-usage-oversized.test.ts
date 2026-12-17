import assert from 'node:assert/strict';
import { closeSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runSessionUsage } from './session-usage.js';

const fixture = fileURLToPath(new URL('../test/fixtures/pi-session.jsonl', import.meta.url));
// Past the longest string V8 builds (2^29 - 24 chars); a whole-file read of this throws.
const PADDING_LINES = 520;
const PADDING_LINE_BYTES = 1024 * 1024;

// Run 43761124: its reviewer's 826 MB pi transcript made accounting read the file as one
// string, which threw `Invalid string length` and failed the review step.
test('Pi accounting streams a transcript larger than the string limit and keeps its totals', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-oversized-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const records = readFileSync(fixture, 'utf8').trim().split('\n');
  // A runner-written line that is not a record: skipped, as a partial line is.
  const padding = Buffer.alloc(PADDING_LINE_BYTES, 'x');
  padding[padding.length - 1] = 0x0a;
  const fd = openSync(file, 'w');
  try {
    writeSync(fd, `${records[0]}\n`);
    for (let line = 0; line < PADDING_LINES; line += 1) writeSync(fd, padding);
    writeSync(fd, `${records.slice(1).join('\n')}\n`);
  } finally {
    closeSync(fd);
  }
  assert.ok(PADDING_LINES * PADDING_LINE_BYTES > 2 ** 29, 'the transcript outgrows a string');

  const output = await runSessionUsage({
    repo: '',
    slotId: 'pi-test',
    action: 'total',
    forcedPath: file,
    forcedRunner: 'pi',
    environment: {},
  });
  assert.match(output, /turns=3\n/);
  assert.match(output, /input_tokens=8\n/);
  assert.match(output, /output_tokens=742\n/);
  assert.match(output, /cache_creation=38822\n/);
  assert.match(output, /cache_read=58613\n/);
  assert.match(output, /total_tokens=98185\n/);
  assert.match(output, new RegExp(`Lines: +${records.length + PADDING_LINES}\\n`));
});

// The streamed count matches the whole-file `split('\n')` it replaced: a CRLF blank row
// is a non-empty `\r` line there, so it still counts.
test('Pi accounting keeps the line count of a CRLF transcript with blank rows', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-crlf-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const text = `${readFileSync(fixture, 'utf8').trim().split('\n').join('\r\n\r\n')}\r\n`;
  writeFileSync(file, text);
  const output = await runSessionUsage({
    repo: '',
    slotId: 'pi-test',
    action: 'total',
    forcedPath: file,
    forcedRunner: 'pi',
    environment: {},
  });
  assert.match(output, /turns=3\n/);
  assert.match(output, /total_tokens=98185\n/);
  const lines = text.split('\n').filter((line) => line.length > 0).length;
  assert.equal(lines, 11);
  assert.match(output, new RegExp(`Lines: +${lines}\\n`));
});
