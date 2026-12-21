/** One row of `ps -axo pid=,ppid=,pgid=,lstart=,<comm|args>=`. */
export interface ProcessCensusRow {
  pid: string;
  parent: string;
  group: number;
  /** The start time, whitespace-normalized: with the pid, a process identity. */
  identity: string;
  command: string;
}

export function parseProcessCensus(stdout: string): ProcessCensusRow[] {
  return stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.+)$/.exec(line);
    return match
      ? [
          {
            pid: match[1],
            parent: match[2],
            group: Number(match[3]),
            identity: match[4].replace(/\s+/g, ' '),
            command: match[5],
          },
        ]
      : [];
  });
}

/** `lsof -Fpn` output as [pid, name] pairs, in output order. */
export function parseLsofNames(stdout: string): Array<[string, string]> {
  const names: Array<[string, string]> = [];
  let pid = '';
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) pid = line.slice(1);
    if (line.startsWith('n')) names.push([pid, line.slice(1)]);
  }
  return names;
}

export function isWithinPath(root: string, file: string): boolean {
  return file === root || file.startsWith(`${root}/`);
}

/** The program path of a row whose `command` holds full arguments (`args=`). */
export function programPath(args: string): string {
  return args.split(/\s/, 1)[0];
}

/**
 * A daemon every slot of the host shares, which keeps the working directory of whichever command
 * happened to start it (adb and watchman both do). It never occupies that checkout, no slot may
 * stop it, and it outlives every run. Only the daemon qualifies: detached, leading its own group.
 * The browser reap alone decides agent-browser, so that one is not listed.
 */
function isSharedHostDaemon(row: ProcessCensusRow, program: string): boolean {
  return (
    row.parent === '1' && String(row.group) === row.pid && /(?:^|\/)(?:adb|watchman)$/.test(program)
  );
}

/** A tmux server or client: it hosts the slot session, it never occupies the checkout. */
export function isTmuxProcess(command: string): boolean {
  const name = command.split(/\s/, 1)[0].split('/').at(-1);
  return name === 'tmux' || name === 'tmux:';
}

/**
 * A process whose directory says nothing about the checkout it is in. `program` is the row's
 * program path, which an `args=` census must take out of its command.
 */
export function occupiesNoCheckout(row: ProcessCensusRow, program = row.command): boolean {
  return isTmuxProcess(program) || isSharedHostDaemon(row, program);
}
