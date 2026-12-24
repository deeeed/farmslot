import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';

import { promptHidden, readStreamUtf8, selectPromptOutputStream } from './password-prompt.js';

test('selectPromptOutputStream writes to an available TTY and keeps --json strictly on stderr', () => {
  const stdout = { isTTY: true, write: () => true };
  const stderr = { isTTY: true, write: () => true };
  // Prefers stderr whenever it is a TTY (both normal and --json).
  assert.equal(selectPromptOutputStream({ stdin: { isTTY: true }, stdout, stderr }), stderr);
  assert.equal(
    selectPromptOutputStream({
      json: true,
      stdin: { isTTY: true },
      stdout: { ...stdout, isTTY: false },
      stderr,
    }),
    stderr,
  );
  // Outside --json, falls back to stdout when stderr is redirected (not a TTY) and stdout is a TTY.
  assert.equal(
    selectPromptOutputStream({
      json: false,
      stdin: { isTTY: true },
      stdout,
      stderr: { ...stderr, isTTY: false },
    }),
    stdout,
  );
  // Under --json, refuses rather than polluting JSON stdout or hanging with an invisible prompt.
  assert.throws(
    () =>
      selectPromptOutputStream({
        json: true,
        stdin: { isTTY: true },
        stdout,
        stderr: { ...stderr, isTTY: false },
      }),
    /require a TTY on stderr/i,
  );
  // Non-TTY stdin or no TTY output stream refuses cleanly.
  assert.throws(
    () => selectPromptOutputStream({ stdin: { isTTY: false }, stdout, stderr }),
    /--password-stdin/i,
  );
  assert.throws(
    () =>
      selectPromptOutputStream({
        stdin: { isTTY: true },
        stdout: { ...stdout, isTTY: false },
        stderr: { ...stderr, isTTY: false },
      }),
    /--password-stdin/i,
  );
});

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

test('promptHidden handles terminal escape sequences, Ctrl-U/Ctrl-W editing keys, and control bytes without corrupting passwords', async () => {
  const runHidden = async (chunks: Array<string | Buffer>): Promise<string> => {
    const input = new PassThrough();
    const promise = promptHidden('Password: ', {
      input,
      output: { write: () => true },
    });
    for (const chunk of chunks) input.write(chunk);
    return await promise;
  };

  // Arrow keys (CSI), Home/End (SS3), Delete (CSI ~), and stray C0 controls across chunk boundaries
  // must be discarded rather than appended as literal bytes.
  assert.equal(
    await runHidden([
      Buffer.from('ab\x1b', 'utf8'),
      Buffer.from('[A\x1b[D\x1b[3', 'utf8'),
      Buffer.from('~\x1bOH\x01\x05cd\r', 'utf8'),
    ]),
    'abcd',
  );

  // Bracketed paste escape wrappers are stripped while preserving the pasted UTF-8 secret.
  assert.equal(
    await runHidden([Buffer.from('\x1b[200~päss🔑word\x1b[201~\n', 'utf8')]),
    'päss🔑word',
  );

  // Ctrl-U clears the entire buffer; Ctrl-W deletes the previous word.
  assert.equal(
    await runHidden([Buffer.from('wrong\u0015correct horse typo\u0017battery\r', 'utf8')]),
    'correct horse battery',
  );

  // Standalone Esc followed immediately by Enter still submits cleanly.
  assert.equal(await runHidden([Buffer.from('ok\x1b\r', 'utf8')]), 'ok');
});

test('--token - takes the token from stdin, and an empty stdin is refused', () => {
  const module = new URL('./password-prompt.ts', import.meta.url).href;
  const script = `const { readTokenArgument } = await import(${JSON.stringify(module)});
process.stdout.write(readTokenArgument('-') + '|' + readTokenArgument('typed'));`;
  const read = (input: string) =>
    spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      input,
      encoding: 'utf8',
      timeout: 20_000,
    });
  assert.equal(read('piped-token\n').stdout, 'piped-token|typed');
  const empty = read('\n');
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /No token on stdin/);
});
