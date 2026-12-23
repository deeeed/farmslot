// What the Work Inspector shows about a session's branch. Read-only Git, on demand, shared by every
// reader of one worktree for a moment.
import { NATIVE_SESSION_WORK_DIRTY_FILES, type NativeSessionWorkGit } from '@farmslot/protocol';

import { limiter } from './cwd-git.js';
import { displayText } from './session-work-unit.js';
import { git } from './session-work-worktree.js';

const TTL_MS = 3_000;
const MAX_ENTRIES = 64;
/** A status or diff of a large checkout takes longer than the row's small reads. */
const TIMEOUT_MS = 8_000;
const BASES = ['origin/HEAD', 'origin/main', 'origin/master'];

const limited = limiter(2);

const FILTER_KEYS = '^(core\\.fsmonitor|filter\\..*\\.(clean|smudge|process|required))$';
/** A submodule is another repository, with settings and filters of its own. */
const OWN_FILES = '--ignore-submodules=dirty';

type Read = (...args: string[]) => Promise<string | undefined>;

/**
 * Repository settings must not run a program because someone looked at a chat. `status` and `diff`
 * pass a changed file through its configured filter (Git LFS is one), so every filter is turned
 * off by name. A changed LFS file then counts its own lines against its pointer's. The names go in the environment, because `-c` cannot carry one with a `=` in it.
 */
async function reader(cwd: string): Promise<Read | undefined> {
  const fixed = ['-c', 'core.fsmonitor=false', '-c', 'core.pager=cat'];
  // `git config` exits 1 without a match, so ask for a key that is always there too.
  const listed = await git(
    cwd,
    [...fixed, 'config', '-z', '--name-only', '--get-regexp', FILTER_KEYS],
    TIMEOUT_MS,
  );
  if (!listed) return undefined;
  const keys = [...new Set(listed.toString().split('\0'))].filter((key) => /^filter\./i.test(key));
  const env: Record<string, string> = { LC_ALL: 'C', GIT_CONFIG_COUNT: String(keys.length) };
  keys.forEach((key, index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = key.endsWith('.required') ? 'false' : '';
  });
  return async (...args) => (await git(cwd, [...fixed, ...args], TIMEOUT_MS, env))?.toString();
}

interface Status {
  branch?: string;
  headSha?: string;
  files: { path: string; status: string }[];
}

/** `git status --porcelain=v2 --branch -z`: the branch, HEAD and every changed path. */
export function parseStatus(output: string): Status {
  const status: Status = { files: [] };
  const entries = output.split('\0');
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const fields = entry.split(' ');
    if (entry.startsWith('# branch.oid ')) status.headSha = fields[2];
    else if (entry.startsWith('# branch.head ')) {
      const name = fields.slice(2).join(' ');
      if (name !== '(detached)') status.branch = name;
    } else if (entry.startsWith('? ')) status.files.push({ path: entry.slice(2), status: '?' });
    else if (/^[12u] /.test(entry)) {
      // Fields before the path: 8 for a change, 9 for a rename or copy, 10 for a conflict.
      const before = { '1': 8, '2': 9, u: 10 }[fields[0] as '1' | '2' | 'u'];
      const change = fields[1]!.replaceAll('.', '');
      status.files.push({
        path: fields.slice(before).join(' '),
        status: fields[0] === 'u' ? 'U' : change[0]!,
      });
      // A rename is followed by the path it had.
      if (fields[0] === '2') index++;
    }
  }
  return status;
}

export function parseShortStat(output: string): NonNullable<NativeSessionWorkGit['diffstat']> {
  const count = (pattern: RegExp) => Number(pattern.exec(output)?.[1] ?? 0);
  return {
    added: count(/(\d+) insertion/),
    deleted: count(/(\d+) deletion/),
    files: count(/(\d+) file/),
  };
}

/** The kind of signature in a raw commit object's header. */
export function signatureKind(commit: string): NativeSessionWorkGit['signature']['kind'] {
  const [header = ''] = commit.split('\n\n', 1);
  const armor = /^gpgsig(?:-sha256)? -----BEGIN ([A-Z ]+)-----/m.exec(header)?.[1];
  if (!armor) return 'none';
  if (armor === 'SSH SIGNATURE') return 'ssh';
  return armor.startsWith('PGP') ? 'gpg' : 'x509';
}

async function readSignature(read: Read): Promise<NativeSessionWorkGit['signature']> {
  const kind = signatureKind((await read('cat-file', 'commit', 'HEAD')) ?? '');
  if (kind === 'none') return { kind, status: 'none' };
  if (kind !== 'ssh') return { kind, status: 'present' };
  // Checked with ssh-keygen itself, whatever program the repository configured for signing.
  const verdict = await read(
    ...['-c', 'gpg.ssh.program=ssh-keygen', '-c', 'log.showSignature=false'],
    ...['log', '-1', '--format=%G?', 'HEAD'],
  );
  const letter = verdict?.trim();
  // Without allowed signers Git cannot tell whose key it is: `N` or `U`, never an invalid one.
  return { kind, status: letter === 'G' ? 'valid' : letter === 'B' ? 'invalid' : 'present' };
}

async function compare(
  read: Read,
): Promise<Pick<NativeSessionWorkGit, 'base' | 'ahead' | 'diffstat'>> {
  const listed = await read(
    'for-each-ref',
    '--format=%(refname:lstrip=2) %(symref:lstrip=2)',
    ...BASES.map((name) => `refs/remotes/${name}`),
  );
  const refs = new Map(
    (listed ?? '')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name = '', target = ''] = line.split(' ');
        return [name, target || name] as const;
      }),
  );
  const base = BASES.map((name) => refs.get(name)).find(Boolean);
  if (!base) return {};
  const [ahead, stat] = await Promise.all([
    read('rev-list', '--count', `refs/remotes/${base}..HEAD`, '--'),
    read(
      ...['diff', '--no-ext-diff', '--no-textconv', OWN_FILES, '--shortstat', '--merge-base'],
      `refs/remotes/${base}`,
      '--',
    ),
  ]);
  return {
    base: displayText(base, 120),
    ...(ahead === undefined ? {} : { ahead: Number(ahead) }),
    ...(stat === undefined ? {} : { diffstat: parseShortStat(stat) }),
  };
}

export async function probeWorktree(cwd: string): Promise<NativeSessionWorkGit | undefined> {
  const read = await reader(cwd);
  if (!read) return undefined;
  const [output, compared, signature] = await Promise.all([
    read('status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal', OWN_FILES),
    compare(read),
    readSignature(read),
  ]);
  if (output === undefined) return undefined;
  const { branch, headSha, files } = parseStatus(output);
  // A repository without a commit has nothing to compare or prove yet.
  if (!headSha || !/^[0-9a-f]{40,64}$/.test(headSha)) return undefined;
  return {
    ...(branch ? { branch: displayText(branch, 200) } : {}),
    headSha,
    ...compared,
    dirtyFiles: files
      .slice(0, NATIVE_SESSION_WORK_DIRTY_FILES)
      .map((file) => ({ path: displayText(file.path, 200), status: file.status })),
    dirtyCount: files.length,
    signature,
  };
}

interface Entry {
  at: number;
  probe: Promise<NativeSessionWorkGit | undefined>;
}

/**
 * One probe per worktree and what its readers last saw (HEAD and the row's revision), reused while
 * it is fresh. A new revision probes again: nothing would read later what an older probe missed.
 */
export class WorktreeGitCache {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly probe = probeWorktree,
  ) {}

  read(cwd: string, ...seen: string[]): Promise<NativeSessionWorkGit | undefined> {
    const key = JSON.stringify([cwd, ...seen]);
    const known = this.entries.get(key);
    if (known && this.now() - known.at < TTL_MS) return known.probe;
    const entry: Entry = { at: this.now(), probe: limited(() => this.probe(cwd)) };
    this.entries.delete(key);
    this.entries.set(key, entry);
    const oldest = this.entries.keys().next();
    if (this.entries.size > MAX_ENTRIES && !oldest.done) this.entries.delete(oldest.value);
    return entry.probe;
  }
}
