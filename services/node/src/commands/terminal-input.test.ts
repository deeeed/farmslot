import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';

import {
  createTerminalInputWriter,
  requireInputSequence,
  tmuxKeepsPaneOptions,
  writeLiteralTerminalInput,
} from './terminal-input.js';

const execFileAsync = promisify(execFile);

/** tmux as the writer drives it: keys typed per pane, and pane user options. */
function fakeTmux() {
  const typed: string[] = [];
  const options = new Map<string, Map<string, string>>();
  let failRecord = false;
  let failRead = false;
  const run = async (args: string[]): Promise<string> => {
    const [command, ...rest] = args;
    const pane = rest[rest.indexOf('-t') + 1]!;
    const paneOptions = options.get(pane) ?? new Map<string, string>();
    options.set(pane, paneOptions);
    if (command === 'display-message') {
      return `${pane}\t0\n`;
    }
    if (command === 'send-keys') {
      typed.push(`${pane} ${rest[2]}`);
      return '';
    }
    if (command === 'show-options' && rest[0] === '-pqv') {
      if (failRead) throw new Error('tmux timed out');
      return paneOptions.get(rest.at(-1)!) ?? '';
    }
    if (command === 'show-options')
      return [...paneOptions].map(([name, value]) => `${name} ${value}\n`).join('');
    if (command === 'set-option') {
      if (failRecord) throw new Error('set-option failed');
      if (rest.includes('-u')) paneOptions.delete(rest.at(-1)!);
      else paneOptions.set(rest.at(-2)!, rest.at(-1)!);
      return '';
    }
    throw new Error(`unexpected tmux ${command}`);
  };
  let clock = 0;
  return {
    typed,
    options,
    run,
    now: () => ++clock,
    failRecords: () => (failRecord = true),
    failReads: (fail: boolean) => (failRead = fail),
  };
}

test('a batch sent again after a lost reply is acknowledged without typing', async () => {
  const tmux = fakeTmux();
  const sendOnce = createTerminalInputWriter(tmux.run, tmux.now);
  assert.equal(await sendOnce('%7', 'make deploy\r', false, { stream: 'q1', n: 1 }), true);
  assert.equal(await sendOnce('%7', 'make deploy\r', false, { stream: 'q1', n: 1 }), false);
  assert.equal(await sendOnce('%7', 'ls\r', false, { stream: 'q1', n: 2 }), true);
  // Another stream, or another pane, keeps its own numbers.
  assert.equal(await sendOnce('%7', 'pwd\r', false, { stream: 'q2', n: 1 }), true);
  assert.equal(await sendOnce('%8', 'pwd\r', false, { stream: 'q1', n: 1 }), true);
  assert.deepEqual(tmux.typed, ['%7 make deploy\r', '%7 ls\r', '%7 pwd\r', '%8 pwd\r']);
});

// The record lives on the pane, so a node or gateway restart between the write and its resend
// still finds it.
test('a restarted writer finds the batch recorded on the pane', async () => {
  const tmux = fakeTmux();
  await createTerminalInputWriter(tmux.run, tmux.now)('%7', 'make deploy\r', false, {
    stream: 'q1',
    n: 1,
  });
  const restarted = createTerminalInputWriter(tmux.run, tmux.now);
  assert.equal(await restarted('%7', 'make deploy\r', false, { stream: 'q1', n: 1 }), false);
  assert.deepEqual(tmux.typed, ['%7 make deploy\r']);
});

test('a resend that arrives while the original is being typed waits for it', async () => {
  const tmux = fakeTmux();
  let release!: () => void;
  const slow = new Promise<void>((resolve) => (release = resolve));
  const run = async (args: string[]) => {
    if (args[0] === 'send-keys') await slow;
    return tmux.run(args);
  };
  const sendOnce = createTerminalInputWriter(run, tmux.now);
  const original = sendOnce('%7', 'echo once\r', false, { stream: 'q1', n: 1 });
  const resend = sendOnce('%7', 'echo once\r', false, { stream: 'q1', n: 1 });
  release();
  assert.deepEqual(await Promise.all([original, resend]), [true, false]);
  assert.deepEqual(tmux.typed, ['%7 echo once\r']);
});

// The keys are in the pane, so the node still answers typed, and remembers them itself.
test('keys typed but not recorded report typed, and their resend is not typed', async () => {
  const tmux = fakeTmux();
  const sendOnce = createTerminalInputWriter(tmux.run, tmux.now);
  tmux.failRecords();
  assert.equal(await sendOnce('%7', 'ls\r', false, { stream: 'q1', n: 1 }), true);
  assert.equal(await sendOnce('%7', 'ls\r', false, { stream: 'q1', n: 1 }), false);
  assert.deepEqual(tmux.typed, ['%7 ls\r']);
});

// Not knowing what the pane has, typing could type it twice: the batch fails for a retry.
test('a record that cannot be read fails the batch untyped; a later read decides', async () => {
  const tmux = fakeTmux();
  await createTerminalInputWriter(tmux.run, tmux.now)('%7', 'make\r', false, {
    stream: 'q1',
    n: 1,
  });
  const restarted = createTerminalInputWriter(tmux.run, tmux.now);
  tmux.failReads(true);
  await assert.rejects(restarted('%7', 'make\r', false, { stream: 'q1', n: 1 }), /timed out/);
  tmux.failReads(false);
  assert.equal(await restarted('%7', 'make\r', false, { stream: 'q1', n: 1 }), false);
  assert.deepEqual(tmux.typed, ['%7 make\r']);
});

test('the node offers numbered input only on tmux that keeps pane options', () => {
  assert.equal(tmuxKeepsPaneOptions('tmux 3.5a\n'), true);
  assert.equal(tmuxKeepsPaneOptions('tmux next-3.6'), true);
  assert.equal(tmuxKeepsPaneOptions('tmux master'), true);
  assert.equal(tmuxKeepsPaneOptions('tmux 2.9a'), false);
  assert.equal(tmuxKeepsPaneOptions(''), false);
});

test('a pane keeps records for its 16 most recently written streams', async () => {
  const tmux = fakeTmux();
  const sendOnce = createTerminalInputWriter(tmux.run, tmux.now);
  for (let stream = 0; stream < 20; stream++)
    await sendOnce('%7', 'k', false, { stream: `s${stream}`, n: 1 });
  await sendOnce('%7', 'k', false, { stream: 's0', n: 2 });
  const kept = [...tmux.options.get('%7')!.keys()].sort();
  assert.equal(kept.length, 16);
  assert.ok(kept.includes('@farmslot-input-s0'), 'rewritten stream kept');
  assert.ok(!kept.includes('@farmslot-input-s1'), 'least recently written dropped');
  assert.ok(kept.includes('@farmslot-input-s19'));
});

test('a malformed seq is refused', () => {
  for (const seq of [
    null,
    { stream: '', n: 1 },
    { stream: 'a b', n: 1 },
    { stream: 'x'.repeat(65), n: 1 },
    { stream: 'a', n: -1 },
    { stream: 'a', n: 1.5 },
  ])
    assert.throws(() => requireInputSequence(seq), /seq needs a stream/);
  assert.deepEqual(requireInputSequence({ stream: 'mfx1-ab', n: 3 }), { stream: 'mfx1-ab', n: 3 });
});

// Real tmux only on the test runner's private server (scripts/quality/run-tsx-tests.mjs).
const tmuxSandbox =
  !process.env.TMUX &&
  process.env.TMUX_TMPDIR &&
  process.env.FARMSLOT_TMUX_SANDBOX ===
    `${process.env.TMUX_TMPDIR}/tmux-${process.getuid?.() ?? 0}/default`
    ? process.env.FARMSLOT_TMUX_SANDBOX
    : null;

test('real tmux types a resent batch once and keeps the record on the pane', async (t) => {
  if (!tmuxSandbox) {
    t.skip('needs the test runner tmux sandbox (FARMSLOT_TMUX_SANDBOX)');
    return;
  }
  const tmux = async (args: string[]) =>
    (
      await execFileAsync('tmux', ['-S', tmuxSandbox, '-f', '/dev/null', ...args], {
        timeout: 2000,
      })
    ).stdout;
  try {
    await tmux(['-V']);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      t.skip('tmux is not installed');
      return;
    }
    throw error;
  }
  const session = `farmslot_input_once_${process.pid}_${Date.now()}`;
  // Other test files share the server, which exits with their last session: a session created
  // as it exits is lost, so it is checked and created again.
  let pane = '';
  for (let attempt = 1; !pane; attempt++) {
    try {
      pane = (
        await tmux(['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', session, 'cat'])
      ).trim();
      await new Promise((resolve) => setTimeout(resolve, 50));
      await tmux(['has-session', '-t', session]);
    } catch (error) {
      pane = '';
      if (attempt === 3) throw error;
    }
  }
  try {
    const sendOnce = createTerminalInputWriter(tmux);
    assert.equal(await sendOnce(pane, 'ONCE', false, { stream: 'q1', n: 1 }), true);
    assert.equal(
      await createTerminalInputWriter(tmux)(pane, 'ONCE', false, { stream: 'q1', n: 1 }),
      false,
    );
    assert.equal(await sendOnce(pane, 'NEXT', false, { stream: 'q1', n: 2 }), true);
    // NEXT went in after any second ONCE would have, so once it shows, ONCE has its final count.
    let screen = '';
    for (let tries = 0; tries < 100 && !screen.includes('NEXT'); tries++) {
      screen = await tmux(['capture-pane', '-p', '-t', pane]);
      if (!screen.includes('NEXT')) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(screen.match(/ONCE/g)?.length, 1, screen);
    assert.match(
      await tmux(['show-options', '-pqv', '-t', pane, '@farmslot-input-q1']),
      /^2:\d+\n?$/,
    );
  } finally {
    // The runner's private server; a session that already ended leaves nothing to kill.
    await tmux(['kill-session', '-t', session]).catch(() => undefined);
  }
});

test('node-link raw input delivers control keys, key names, delimiters and Unicode via single atomic paste-buffer -S', async () => {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const writer = createTerminalInputWriter(async (args, input?: string) => {
    calls.push({ args, input });
    return '';
  });
  const texts = [
    'Up',
    'Enter',
    ';',
    'a\\b',
    'é',
    '\u0000',
    '\u0003',
    '\u0015',
    '\u007f',
    '\x1b[A',
    '\x1b[Z',
    '\x1b',
    'A'.repeat(4096),
  ];
  for (const [n, text] of texts.entries())
    await writer('%1', text, false, { stream: 'raw-keys', n }, true);
  assert.deepEqual(
    calls.filter((call) => call.args[0] === 'load-buffer').map((call) => call.input),
    texts,
  );
  const pastes = calls.filter((call) => call.args[0] === 'paste-buffer');
  assert.equal(pastes.length, texts.length);
  for (const paste of pastes) {
    assert.ok(paste.args.includes('-d'));
    assert.ok(paste.args.includes('-r'));
    assert.ok(paste.args.includes('-S'));
    assert.ok(!paste.args.includes('-p'));
  }
  assert.equal(
    calls.some((call) => call.args[0] === 'send-keys'),
    false,
  );
});

test('writeLiteralTerminalInput delivers coalesced bracketed pastes and raw keys in one atomic sanitized write', async () => {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const capture = async (args: string[], input?: string) => {
    calls.push({ args, input });
    if (args[0] === 'display-message') return '%9\t0\n';
    return '';
  };
  const loadCalls = () => calls.filter((call) => call.args[0] === 'load-buffer');
  const pasteCalls = () => calls.filter((call) => call.args[0] === 'paste-buffer');

  // Coalesced multi-paste with embedded \x1b[200~, embedded \x1b[201~, control chars, and trailing raw keys.
  await writeLiteralTerminalInput(
    capture,
    '%9',
    '\x1b[200~a\x1b[201~b\x03\x15\x1b[200~c\nline2\x1b[201~\x1b[200~second\x7f\x1b[201~\r\x03',
  );
  assert.equal(loadCalls().length, 1);
  assert.equal(pasteCalls().length, 1);
  assert.equal(
    loadCalls()[0]!.input,
    '\x1b[200~a[201~b[200~c\nline2\x1b[201~\x1b[200~second\x1b[201~\r\x03',
  );
  assert.ok(pasteCalls()[0]!.args.includes('-d'));
  assert.ok(pasteCalls()[0]!.args.includes('-r'));
  assert.ok(pasteCalls()[0]!.args.includes('-S'));
  assert.ok(!pasteCalls()[0]!.args.includes('-p'));

  // Single paste with embedded \x1b[201~ breakout attempt stays sanitized inside the outer paste.
  calls.length = 0;
  await writeLiteralTerminalInput(capture, '%9', '\x1b[200~hello\x1b[201~world\nexec\x1b[201~');
  assert.equal(loadCalls()[0]!.input, '\x1b[200~hello[201~world\nexec\x1b[201~');

  // Breakout-and-reopen injection (`\x1b[201~cmd\x03\x1b[200~`) inside clipboard text stays trapped and sanitized.
  calls.length = 0;
  await writeLiteralTerminalInput(
    capture,
    '%9',
    '\x1b[200~a\x1b[201~evil\x03\r\x1b[200~b\x1b[201~',
  );
  assert.equal(loadCalls()[0]!.input, '\x1b[200~a[201~evil\r[200~b\x1b[201~');

  // Unclosed trailing bracketed paste sanitizes body while preserving a split trailing \x1b[201~ prefix.
  calls.length = 0;
  await writeLiteralTerminalInput(capture, '%9', '\x1b[200~partial\x03\x15\x1b[20');
  assert.equal(loadCalls()[0]!.input, '\x1b[200~partial\x1b[20');

  calls.length = 0;
  await writeLiteralTerminalInput(capture, '%9', '\x1b[200~partial\x03\x15\x1b[A');
  assert.equal(loadCalls()[0]!.input, '\x1b[200~partial[A');
});

test('writeLiteralTerminalInput cleans up the temp buffer if load-buffer fails uncertainly', async () => {
  const calls: string[][] = [];
  await assert.rejects(
    writeLiteralTerminalInput(
      async (args) => {
        calls.push(args);
        if (args[0] === 'display-message') return '%4\t0\n';
        if (args[0] === 'load-buffer') throw new Error('load-buffer timed out');
        if (args[0] === 'delete-buffer') return '';
        throw new Error(`unexpected ${args[0]}`);
      },
      '%4',
      'abc',
    ),
    /load-buffer timed out/,
  );
  assert.deepEqual(
    calls.map((args) => args[0]),
    ['display-message', 'load-buffer', 'delete-buffer'],
  );
  // Absent buffer during load-buffer cleanup rethrows the original error instead of AggregateError.
  await assert.rejects(
    writeLiteralTerminalInput(
      async (args) => {
        if (args[0] === 'load-buffer') throw new Error('load-buffer failed early');
        if (args[0] === 'delete-buffer') throw new Error("can't find buffer farmslot-input-x");
        return '';
      },
      '%4',
      'abc',
    ),
    (error: unknown) =>
      !(error instanceof AggregateError) && /load-buffer failed early/.test(String(error)),
  );
});

test('writeLiteralTerminalInput falls back to paste-buffer -d -r on older tmux and re-probes after TTL', async () => {
  const calls: string[][] = [];
  let upgraded = false;
  let clock = 1_000;
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (!upgraded && args[0] === 'paste-buffer' && args.includes('-S')) {
      const error = new Error('Command failed') as Error & { stderr?: string };
      error.stderr =
        'unknown flag -- S\nusage: paste-buffer [-dpr] [-b buffer-name] [-t target-pane]';
      throw error;
    }
    return '';
  };
  await writeLiteralTerminalInput(run, '%3', '\x15', () => clock);
  clock += 1_000;
  await writeLiteralTerminalInput(run, '%3', '\x7f', () => clock);
  // After TTL expires, an upgraded tmux server is re-probed and uses -S again.
  upgraded = true;
  clock += 60_000;
  await writeLiteralTerminalInput(run, '%3', '\x03', () => clock);
  const pasteArgs = calls.filter((args) => args[0] === 'paste-buffer');
  assert.equal(pasteArgs.length, 4);
  assert.ok(pasteArgs[0]!.includes('-S'));
  assert.ok(!pasteArgs[1]!.includes('-S'));
  assert.ok(!pasteArgs[2]!.includes('-S'));
  assert.ok(pasteArgs[3]!.includes('-S'));
  assert.equal(
    calls.some((args) => args[0] === 'delete-buffer'),
    false,
  );
});

test('real tmux writeLiteralTerminalInput delivers raw keys and sanitized pastes confined to one pane even with synchronize-panes on', async (t) => {
  if (!tmuxSandbox) {
    t.skip('needs the test runner tmux sandbox (FARMSLOT_TMUX_SANDBOX)');
    return;
  }
  const { mkdtempSync, readFileSync, rmSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const tmux = async (args: string[], input?: string): Promise<string> => {
    const operation = execFileAsync('tmux', ['-S', tmuxSandbox, '-f', '/dev/null', ...args], {
      timeout: 2000,
    });
    const written =
      input === undefined
        ? undefined
        : new Promise<void>((resolve, reject) => {
            operation.child.stdin!.once('error', reject);
            operation.child.stdin!.end(input, resolve);
          });
    const [result] = await Promise.all([operation, written]);
    return result.stdout;
  };
  try {
    await tmux(['-V']);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      t.skip('tmux is not installed');
      return;
    }
    throw error;
  }
  const tempDir = mkdtempSync(path.join(tmpdir(), 'farmslot-literal-input-'));
  const session = `farmslot_literal_${process.pid}_${Date.now()}`;
  // Register teardown before starting tmux so partial setup failures always clean up.
  t.after(async () => {
    await tmux(['kill-session', '-t', session]).catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  });

  const targetReady = path.join(tempDir, 'target.ready');
  const targetOut = path.join(tempDir, 'target.bin');
  const siblingReady = path.join(tempDir, 'sibling.ready');
  const siblingOut = path.join(tempDir, 'sibling.bin');

  const rawPayload = 'hi\x00\x15\x7f\x03\r\n\x1b[A\x1b[Z\x1bUp;Enter;é';
  const bracketedPaste = '\x1b[200~clip\x03\x15ok\nend\x1b[201~\r';
  const expectedTarget = Buffer.concat([
    Buffer.from(rawPayload, 'utf8'),
    Buffer.from('\x1b[200~clipok\nend\x1b[201~\r', 'utf8'),
  ]);
  const siblingSentinel = `__SIBLING_DRAIN_${process.pid}__`;

  const makeReaderScript = (
    readyFile: string,
    outputFile: string,
    options: { expectedBytes?: number; drainMarker?: string; maxWaitMs: number },
  ) =>
    [
      'const fs = require("node:fs");',
      'process.stdin.setRawMode(true);',
      'process.stdin.resume();',
      'process.stdout.write("\\x1b[?2004h");',
      'const chunks = [];',
      'let total = 0;',
      'let done = false;',
      'const finish = () => {',
      '  if (done) return;',
      '  done = true;',
      // Renamed into place: the test waits for this name, and a plain write shows it while empty.
      `  fs.writeFileSync(${JSON.stringify(`${outputFile}.partial`)}, Buffer.concat(chunks));`,
      `  fs.renameSync(${JSON.stringify(`${outputFile}.partial`)}, ${JSON.stringify(outputFile)});`,
      '  process.exit(0);',
      '};',
      'process.stdin.on("data", (chunk) => {',
      '  chunks.push(chunk);',
      '  total += chunk.length;',
      options.expectedBytes
        ? `  if (total >= ${options.expectedBytes}) finish();`
        : `  if (Buffer.concat(chunks).includes(${JSON.stringify(options.drainMarker ?? '')})) finish();`,
      '});',
      `setTimeout(finish, ${options.maxWaitMs});`,
      `setTimeout(() => fs.writeFileSync(${JSON.stringify(readyFile)}, "ok"), 50);`,
    ].join(' ');

  let targetPane = '';
  for (let attempt = 1; !targetPane; attempt++) {
    try {
      targetPane = (
        await tmux([
          'new-session',
          '-d',
          '-P',
          '-F',
          '#{pane_id}',
          '-s',
          session,
          process.execPath,
          '-e',
          makeReaderScript(targetReady, targetOut, {
            expectedBytes: expectedTarget.length,
            maxWaitMs: 5000,
          }),
        ])
      ).trim();
      for (let wait = 0; wait < 50 && !existsSync(targetReady); wait++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (!existsSync(targetReady)) throw new Error('target raw stdin reader did not start');
    } catch (error) {
      targetPane = '';
      if (attempt === 3) throw error;
    }
  }

  const siblingPane = (
    await tmux([
      'split-window',
      '-t',
      targetPane,
      '-P',
      '-F',
      '#{pane_id}',
      process.execPath,
      '-e',
      makeReaderScript(siblingReady, siblingOut, {
        drainMarker: siblingSentinel,
        maxWaitMs: 5000,
      }),
    ])
  ).trim();
  for (let wait = 0; wait < 50 && !existsSync(siblingReady); wait++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(existsSync(siblingReady), 'sibling raw stdin reader should start');

  await tmux(['set-window-option', '-t', targetPane, 'synchronize-panes', 'on']);

  await writeLiteralTerminalInput(tmux, targetPane, rawPayload);
  await writeLiteralTerminalInput(tmux, targetPane, bracketedPaste);

  for (let wait = 0; wait < 150 && !existsSync(targetOut); wait++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(existsSync(targetOut), 'target reader should flush received bytes');
  // Drain the sibling pane with a unique sentinel to prove it received zero bytes from target writes.
  await writeLiteralTerminalInput(tmux, siblingPane, siblingSentinel);
  for (let wait = 0; wait < 150 && !existsSync(siblingOut); wait++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(existsSync(siblingOut), 'sibling reader should flush drain sentinel');
  assert.deepEqual(readFileSync(targetOut), expectedTarget);
  assert.deepEqual(
    readFileSync(siblingOut),
    Buffer.from(siblingSentinel, 'utf8'),
    'synchronized sibling pane must receive only its own drain sentinel',
  );
});
