import { readFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

import { InvalidArgumentError } from 'commander';

import { assertPersonPassword } from '@farmslot/credential-store';

export interface PromptStreamSelectionOptions {
  json?: boolean;
  stdin?: { isTTY?: boolean };
  stdout?: Pick<NodeJS.WritableStream, 'write'> & { isTTY?: boolean };
  stderr?: Pick<NodeJS.WritableStream, 'write'> & { isTTY?: boolean };
}

/**
 * Picks the visible terminal stream for interactive password prompts:
 * - Prefers stderr whenever it is a TTY so stdout remains clean for piping or `--json`.
 * - Under `--json`, requires a TTY on stderr and refuses rather than touching stdout or hiding the prompt.
 * - Outside `--json`, falls back to stdout when stderr is redirected and stdout is a TTY.
 */
export function selectPromptOutputStream(
  opts: PromptStreamSelectionOptions = {},
): Pick<NodeJS.WritableStream, 'write'> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  if (!stdin.isTTY) {
    throw new Error('Run this in a terminal, or pipe the password with --password-stdin.');
  }
  if (stderr.isTTY) return stderr;
  if (!opts.json && stdout.isTTY) return stdout;
  throw new Error(
    opts.json
      ? 'Interactive password prompts with --json require a TTY on stderr, or pipe the password with --password-stdin.'
      : 'Run this in a terminal, or pipe the password with --password-stdin.',
  );
}

export async function readNewPassword(opts: {
  passwordStdin?: boolean;
  json?: boolean;
}): Promise<string> {
  if (opts.passwordStdin) {
    const password = (await readStreamUtf8(process.stdin)).replace(/\r?\n$/u, '');
    assertPersonPassword(password);
    return password;
  }
  return promptNewPassword({ json: opts.json });
}

/** Reads an existing password for login: hidden single prompt on a TTY, or stdin via --password-stdin. */
export async function readExistingPassword(opts: {
  passwordStdin?: boolean;
  json?: boolean;
}): Promise<string> {
  if (opts.passwordStdin) {
    const password = (await readStreamUtf8(process.stdin)).replace(/\r?\n$/u, '');
    if (!password) throw new Error('Password cannot be empty.');
    return password;
  }
  const output = selectPromptOutputStream({ json: opts.json });
  const password = await promptHidden('Password: ', { output });
  if (!password) throw new Error('Password cannot be empty.');
  return password;
}

/**
 * The `--token` value, or the token piped to `--token -`: a value in argv is readable in the
 * process list and kept in shell history.
 */
export function readTokenArgument(value: string): string {
  if (value !== '-') return value;
  const token = readFileSync(0, 'utf8').trim();
  if (!token) throw new InvalidArgumentError('No token on stdin.');
  return token;
}

/** Asks twice on a terminal; never takes a password from argv, where shell history keeps it. */
export async function promptNewPassword(opts: { json?: boolean } = {}): Promise<string> {
  const output = selectPromptOutputStream({ json: opts.json });
  const password = await promptHidden('Password: ', { output });
  assertPersonPassword(password);
  if ((await promptHidden('Confirm password: ', { output })) !== password)
    throw new Error('The passwords did not match. Nothing was changed.');
  return password;
}

export interface HiddenPromptStreams {
  input: NodeJS.ReadableStream & { setRawMode?: (mode: boolean) => void };
  output: Pick<NodeJS.WritableStream, 'write'>;
}

export function promptHidden(
  question: string,
  streams: Partial<HiddenPromptStreams> = {},
): Promise<string> {
  const input: HiddenPromptStreams['input'] = streams.input ?? process.stdin;
  const output: HiddenPromptStreams['output'] = streams.output ?? process.stderr;
  return new Promise((resolve, reject) => {
    // Store Unicode code points rather than UTF-16 code units so Backspace deletes an entire
    // astral character (e.g. emoji) instead of leaving behind an unpaired surrogate.
    const chars: string[] = [];
    const decoder = new StringDecoder('utf8');
    let escapeState: 'normal' | 'esc' | 'csi' | 'ss3' = 'normal';
    const finish = (settle: () => void) => {
      input.off('data', onData);
      input.setRawMode?.(false);
      input.pause();
      output.write('\n');
      settle();
    };
    const appendPrintable = (text: string) => {
      for (const character of text) {
        const code = character.codePointAt(0) ?? 0;
        if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
        chars.push(character);
      }
    };
    const onData = (chunk: string | Buffer) => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      for (const character of text) {
        if (character === '\r' || character === '\n') {
          escapeState = 'normal';
          appendPrintable(decoder.end());
          return finish(() => resolve(chars.join('')));
        }
        if (character === '\u0003') {
          escapeState = 'normal';
          return finish(() => reject(new Error('Cancelled.')));
        }
        const code = character.codePointAt(0) ?? 0;
        if (escapeState === 'esc') {
          if (character === '[') {
            escapeState = 'csi';
          } else if (character === 'O') {
            escapeState = 'ss3';
          } else {
            // Discard Alt+key or standalone escape follower without mutating the buffer.
            escapeState = 'normal';
          }
          continue;
        }
        if (escapeState === 'csi') {
          // CSI sequences (\x1b[...) continue through parameter/intermediate bytes (0x20-0x3f)
          // and terminate on the final byte (0x40-0x7e), e.g. arrow keys or bracketed paste tags.
          if (code >= 0x20 && code <= 0x3f) continue;
          escapeState = 'normal';
          continue;
        }
        if (escapeState === 'ss3') {
          // SS3 sequences (\x1bO<char>) consume one trailing byte (e.g. Home/End/F1-F4).
          escapeState = 'normal';
          continue;
        }
        if (character === '\u001b') {
          escapeState = 'esc';
          continue;
        }
        if (character === '\u007f' || character === '\b') {
          chars.pop();
        } else if (character === '\u0015') {
          // Ctrl-U clears the current line buffer.
          chars.length = 0;
        } else if (character === '\u0017') {
          // Ctrl-W deletes trailing spaces followed by the previous word.
          while (chars.length > 0 && /\s/u.test(chars[chars.length - 1])) chars.pop();
          while (chars.length > 0 && !/\s/u.test(chars[chars.length - 1])) chars.pop();
        } else if (code >= 0x20 && !(code >= 0x7f && code <= 0x9f)) {
          chars.push(character);
        }
      }
    };
    output.write(question);
    input.setRawMode?.(true);
    input.setEncoding('utf8');
    input.on('data', onData);
    input.resume();
  });
}

/** Decodes a UTF-8 stream across arbitrary Buffer chunk boundaries without corrupting multi-byte characters. */
export async function readStreamUtf8(stream: NodeJS.ReadableStream): Promise<string> {
  const decoder = new StringDecoder('utf8');
  let text = '';
  for await (const chunk of stream) {
    text += typeof chunk === 'string' ? chunk : decoder.write(chunk as Buffer);
  }
  text += decoder.end();
  return text;
}
