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

/**
 * A daemon every slot of the host shares, which keeps the working directory of whichever command
 * happened to start it (adb, watchman and an OpenSSH `ControlPersist` master all do). It never occupies that checkout, no slot may
 * stop it, and it outlives every run. Only the server's own command line qualifies, detached and
 * leading its group: a detached client such as `adb logcat -f` still works in the checkout. The
 * browser reap alone decides agent-browser, so that one is not listed.
 */
function isSharedHostDaemon(row: ProcessCensusRow, args: string): boolean {
  return (
    leadsDetachedGroup(row) &&
    (/^(?:\S*\/)?adb\s(?:.*\s)?fork-server server(?:\s|$)/.test(args) ||
      /^(?:\S*\/)?watchman\s(?:.*\s)?--foreground(?:\s|$)/.test(args) ||
      isSshMuxMaster(args))
  );
}

/**
 * The title OpenSSH gives a backgrounded `ControlPersist` master: `ssh: <control path> [mux]`.
 * Other checkouts' Git and SSH commands share its connection, and each keeps its own process.
 */
export function isSshMuxMaster(args: string): boolean {
  return /^ssh: \S.* \[mux\]\s*$/.test(args);
}

function leadsDetachedGroup(row: ProcessCensusRow): boolean {
  return row.parent === '1' && String(row.group) === row.pid;
}

/** A tmux server or client: it hosts the slot session, it never occupies the checkout. */
export function isTmuxProcess(command: string): boolean {
  const name = command.split(/\s/, 1)[0].split('/').at(-1);
  return name === 'tmux' || name === 'tmux:';
}

const programOf = (row: ProcessCensusRow) => row.command.split(/\s/, 1)[0].split('/').at(-1);

/** `cat` without arguments: it reads its input and nothing of the checkout. */
const BARE_CAT = /^(?:\S*\/)?cat$/;
/** The log is one shell word, quoted or not: what follows it would be a file `cat` reads. */
const LOG_PIPE_SHELL =
  /^(?:\S*\/)?(?:sh|bash|dash) -c cat >> (?:'[^']*'|\\'|[^\s'"\\;&|<>()$`*?#])+$/;

/** The programs tmux servers run directly that may be a log pipe; their arguments decide. */
function logPipeCandidates(rows: readonly ProcessCensusRow[]): ProcessCensusRow[] {
  const servers = new Set(rows.filter((row) => isTmuxProcess(row.command)).map((row) => row.pid));
  return rows.filter(
    (row) => servers.has(row.parent) && /^(?:sh|bash|dash|cat)$/.test(programOf(row) ?? ''),
  );
}

const childrenOf = (rows: readonly ProcessCensusRow[], parent: ProcessCensusRow) =>
  rows.filter((row) => row.parent === parent.pid);

/**
 * The `cat >> <log>` commands tmux servers run for `pipe-pane`: `sh -c` with its `cat`, or that
 * `cat` alone where the shell execs it. They keep the directory the server was started in,
 * whichever pane they log, and end with that pane.
 */
export function tmuxLogPipePids(
  rows: readonly ProcessCensusRow[],
  argsOf: (row: ProcessCensusRow) => string = (row) => row.command,
): Set<string> {
  const pipes = new Set<string>();
  for (const row of logPipeCandidates(rows)) {
    const args = argsOf(row).trim();
    if (BARE_CAT.test(args)) pipes.add(row.pid);
    if (!LOG_PIPE_SHELL.test(args)) continue;
    const children = childrenOf(rows, row);
    if (children.some((child) => !BARE_CAT.test(argsOf(child).trim()))) continue;
    for (const member of [row, ...children]) pipes.add(member.pid);
  }
  return pipes;
}

/** A process whose directory says nothing about the checkout it is in. */
export function occupiesNoCheckout(row: ProcessCensusRow, args: string): boolean {
  return isTmuxProcess(args) || isSharedHostDaemon(row, args);
}

/**
 * The same over a `comm=` census. That names a daemon's program but not whether it is the server,
 * so `readArgs` answers `pid args` lines for the few candidates; one it leaves out is an occupant.
 */
export async function checkoutlessPids(
  rows: readonly ProcessCensusRow[],
  readArgs: (pids: string[]) => Promise<string>,
): Promise<Set<string>> {
  // A process that retitles itself shows the title as its `comm` on macOS, and `ssh` on Linux.
  const candidates = [
    ...rows.filter(
      (row) => leadsDetachedGroup(row) && /(?:^|\/)(?:adb|watchman|ssh)$/.test(row.command),
    ),
    ...logPipeCandidates(rows).flatMap((row) => [row, ...childrenOf(rows, row)]),
  ];
  const args = new Map<string, string>();
  if (candidates.length)
    for (const line of (await readArgs(candidates.map((row) => row.pid))).split('\n')) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (match) args.set(match[1], match[2]);
    }
  return new Set([
    ...tmuxLogPipePids(rows, (row) => args.get(row.pid) ?? ''),
    ...rows
      .filter((row) => occupiesNoCheckout(row, args.get(row.pid) ?? row.command))
      .map((row) => row.pid),
  ]);
}

/** The same over an `args=` census, which names every process in full. */
export function checkoutlessArgsPids(rows: readonly ProcessCensusRow[]): Set<string> {
  return new Set([
    ...tmuxLogPipePids(rows),
    ...rows.filter((row) => occupiesNoCheckout(row, row.command)).map((row) => row.pid),
  ]);
}
