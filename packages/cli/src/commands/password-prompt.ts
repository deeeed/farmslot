import { assertPersonPassword } from '@farmslot/credential-store';

export async function readNewPassword(opts: { passwordStdin?: boolean }): Promise<string> {
  if (opts.passwordStdin) {
    const password = (await readAll(process.stdin)).replace(/\r?\n$/u, '');
    assertPersonPassword(password);
    return password;
  }
  return promptNewPassword();
}

/** Reads an existing password for login: hidden single prompt on a TTY, or stdin via --password-stdin. */
export async function readExistingPassword(opts: { passwordStdin?: boolean }): Promise<string> {
  if (opts.passwordStdin) {
    const password = (await readAll(process.stdin)).replace(/\r?\n$/u, '');
    if (!password) throw new Error('Password cannot be empty.');
    return password;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('Run this in a terminal, or pipe the password with --password-stdin.');
  const password = await promptHidden('Password: ');
  if (!password) throw new Error('Password cannot be empty.');
  return password;
}

/** Asks twice on a terminal; never takes a password from argv, where shell history keeps it. */
export async function promptNewPassword(): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('Run this in a terminal, or pipe the password with --password-stdin.');
  const password = await promptHidden('Password: ');
  assertPersonPassword(password);
  if ((await promptHidden('Confirm password: ')) !== password)
    throw new Error('The passwords did not match. Nothing was changed.');
  return password;
}

export interface HiddenPromptStreams {
  input: NodeJS.ReadableStream & { setRawMode?: (mode: boolean) => void };
  output: Pick<NodeJS.WritableStream, 'write'>;
}

export function promptHidden(
  question: string,
  streams: HiddenPromptStreams = { input: process.stdin, output: process.stdout },
): Promise<string> {
  const { input, output } = streams;
  return new Promise((resolve, reject) => {
    // Store Unicode code points rather than UTF-16 code units so Backspace deletes an entire
    // astral character (e.g. emoji) instead of leaving behind an unpaired surrogate.
    const chars: string[] = [];
    const finish = (settle: () => void) => {
      input.off('data', onData);
      input.setRawMode?.(false);
      input.pause();
      output.write('\n');
      settle();
    };
    const onData = (chunk: string | Buffer) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const character of text) {
        if (character === '\r' || character === '\n') return finish(() => resolve(chars.join('')));
        if (character === '\u0003') return finish(() => reject(new Error('Cancelled.')));
        if (character === '\u007f' || character === '\b') chars.pop();
        else chars.push(character);
      }
    };
    output.write(question);
    input.setRawMode?.(true);
    input.setEncoding('utf8');
    input.on('data', onData);
    input.resume();
  });
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += String(chunk);
  return text;
}
