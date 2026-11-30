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

function promptHidden(question: string): Promise<string> {
  const input = process.stdin;
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (settle: () => void) => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
      settle();
    };
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === '\r' || character === '\n') return finish(() => resolve(value));
        if (character === '\u0003') return finish(() => reject(new Error('Cancelled.')));
        if (character === '\u007f' || character === '\b') value = value.slice(0, -1);
        else value += character;
      }
    };
    process.stdout.write(question);
    input.setRawMode(true);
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
