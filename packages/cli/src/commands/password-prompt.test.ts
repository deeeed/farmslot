import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';

import { promptHidden, readStreamUtf8 } from './password-prompt.js';

test('readStreamUtf8 decodes multi-byte UTF-8 passwords split across arbitrary Buffer chunk boundaries', async () => {
  const password = 'pässwörd🔐🔑-日本語\n';
  const raw = Buffer.from(password, 'utf8');
  // Split into 1-byte Buffer chunks so every multi-byte UTF-8 sequence crosses chunk boundaries.
  const oneByteChunks = Array.from(raw, (byte) => Buffer.from([byte]));
  const decoded = await readStreamUtf8(Readable.from(oneByteChunks));
  assert.equal(decoded, password);
});

test('promptHidden writes prompts to stderr by default and handles split UTF-8 bytes plus emoji backspace', async (t) => {
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  let stdoutWritten = '';
  let stderrWritten = '';
  t.after(() => {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
  });
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutWritten += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrWritten += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;

  // Verify default output stream is stderr (never polluting stdout).
  const defaultInput = new PassThrough();
  const defaultPromise = promptHidden('Password: ', { input: defaultInput });
  defaultInput.write(Buffer.from('secret\n', 'utf8'));
  assert.equal(await defaultPromise, 'secret');
  assert.equal(stdoutWritten, '');
  assert.equal(stderrWritten, 'Password: \n');

  // Verify split multi-byte UTF-8 input and astral backspace on custom raw-buffer stream.
  const input = new PassThrough();
  let promptOutput = '';
  const promise = promptHidden('Enter: ', {
    input,
    output: {
      write(chunk: string | Uint8Array) {
        promptOutput += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      },
    },
  });
  // Write 'päss🔐x' + backspace + '🔑\r' split byte-by-byte so multi-byte sequences cross chunks.
  const bytes = Buffer.from('päss🔐x\u007f🔑\r', 'utf8');
  for (const byte of bytes) {
    input.write(Buffer.from([byte]));
  }
  assert.equal(await promise, 'päss🔐🔑');
  assert.equal(promptOutput, 'Enter: \n');
});
