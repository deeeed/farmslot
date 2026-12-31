// onboarding/pack-status.ts: which version each project has, and what its remote last answered.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  isRecord,
  type PackCheck,
  type PackCheckError,
  type PackCheckState,
  type PackOrigin,
  type ProjectSourceStatus,
} from '@farmslot/protocol';
import {
  farmslotHome,
  isGitPackSource,
  resolvePackCheckoutDir,
} from '@farmslot/protocol/node/farmslot-home';

import { gitOriginUrl } from './git-probe.js';
import { projectName } from './pack.js';
import { PackOperationError } from './pack-error.js';
import { PACK_WINS, readInstalledBase, resolveProject } from './pack-files.js';
import {
  classifyRemoteFailure,
  directoryCommits,
  REMOTE_TIMEOUT_MS,
  unattendedGitEnv,
} from './pack-git.js';
import {
  FULL_SHA,
  packSourceUrl,
  sourceBoundProjects,
  withoutUrlCredentials,
} from './pack-source.js';
import { writeJsonAtomic } from './pool-config.js';
import { type PackState, readState, type Workspace } from './workspace.js';

const checksFile = () => join(farmslotHome(), 'state', 'pack-update-checks.json');

export function readPackChecks(): Record<string, PackCheck> {
  const file = checksFile();
  if (!existsSync(file)) return {};
  const stored: unknown = JSON.parse(readFileSync(file, 'utf-8'));
  return isRecord(stored) && isRecord(stored.packs)
    ? (stored.packs as Record<string, PackCheck>)
    : {};
}

/**
 * Compare the last answer with what is installed now, not with what was installed when it was
 * asked: an update applied since then clears the badge without another request.
 */
export function packCheckState(
  origin: PackOrigin | undefined,
  { remoteShas, lastCheckedAt }: Pick<PackCheck, 'remoteShas' | 'lastCheckedAt'>,
): PackCheckState {
  // An answer older than the fetch that was installed says nothing about what came after it.
  if (lastCheckedAt && origin?.installedAt && lastCheckedAt < origin.installedAt) return 'current';
  if (!origin?.installedSha || !remoteShas['.']) return 'unknown';
  const installed = [{ path: '.', sha: origin.installedSha }, ...(origin.submodules ?? [])];
  if (installed.some(({ path, sha }) => remoteShas[path] !== undefined && remoteShas[path] !== sha))
    return 'update-available';
  return installed.every(({ path }) => remoteShas[path] !== undefined) ? 'current' : 'unknown';
}

/** The recorded origin, or what an older install's clone proves while it still matches the hash. */
function packOrigin(ws: Workspace, name: string, pack: PackState): PackOrigin | undefined {
  if (pack.origin) return pack.origin;
  if (!isGitPackSource(pack.source) || !readInstalledBase(ws, name, pack)) return undefined;
  const commits = directoryCommits(resolvePackCheckoutDir(ws.root, pack.source));
  if (!commits) return undefined;
  return {
    kind: 'git',
    installedSha: commits.sha,
    ...(commits.submodules.length > 0 ? { submodules: commits.submodules } : {}),
    autoCheckUpdates: false,
  };
}

/** Local edits per project of one pack, against what it was installed from. */
function localEdits(ws: Workspace, name: string, pack: PackState): Map<string, number> {
  const base = readInstalledBase(ws, name, pack);
  const checkout = resolvePackCheckoutDir(ws.root, pack.source);
  if (!base || !existsSync(checkout)) return new Map();
  return new Map(
    base.pack.projects
      .filter((proj) => pack.projects.includes(projectName(proj)))
      .filter((proj) => base.tree.has(`${proj.dir}/project.json`))
      .map((proj) => [
        projectName(proj),
        resolveProject(proj, checkout, ws, base, base, PACK_WINS).files.length,
      ]),
  );
}

/** Version and update status of every project, or one. Never touches the network. */
export function projectSourceStatus(ws: Workspace, project?: string): ProjectSourceStatus[] {
  const packs = Object.entries(readState(ws)?.packs ?? {});
  const bound = sourceBoundProjects();
  const checks = readPackChecks();
  const placed = existsSync(ws.projectsDir)
    ? readdirSync(ws.projectsDir).filter((name) =>
        existsSync(join(ws.projectsDir, name, 'project.json')),
      )
    : [];
  const names = [
    ...new Set([...placed, ...packs.flatMap(([, pack]) => pack.projects), ...bound]),
  ].sort();
  if (project !== undefined && !names.includes(project))
    throw new PackOperationError(
      'NOT_INSTALLED',
      `no project '${project}' (have: ${names.join(', ') || 'none'})`,
    );
  const wanted = names.filter((name) => project === undefined || name === project);
  const details = new Map(
    packs
      .filter(([, pack]) => pack.projects.some((name) => wanted.includes(name)))
      .map(([name, pack]) => [
        name,
        { origin: packOrigin(ws, name, pack), edits: localEdits(ws, name, pack) },
      ]),
  );
  return wanted.map((name): ProjectSourceStatus => {
    if (bound.has(name)) return { project: name, kind: 'source-bound', localEdits: 0 };
    const pack = packs.find(([, entry]) => entry.projects.includes(name))?.[0];
    const detail = pack === undefined ? undefined : details.get(pack);
    if (pack === undefined || !detail) return { project: name, kind: 'unmanaged', localEdits: 0 };
    const check = checks[pack];
    return {
      project: name,
      kind: 'installed',
      pack,
      ...(detail.origin ? { origin: detail.origin } : {}),
      ...(check ? { check: { ...check, state: packCheckState(detail.origin, check) } } : {}),
      localEdits: detail.edits.get(name) ?? 0,
    };
  });
}

type RemoteAnswer = { sha: string } | { error: PackCheckError };

/** The commit a branch, tag or the default branch names on the remote now. */
function askRemote(url: string, ref: string | undefined): Promise<RemoteAnswer> {
  try {
    packSourceUrl(url);
  } catch (error) {
    // An older install may record a URL the rule refuses now; it is reported, never contacted.
    if (error instanceof PackOperationError) return Promise.resolve({ error: 'refused' });
    throw error;
  }
  if (ref !== undefined && FULL_SHA.test(ref)) return Promise.resolve({ sha: ref });
  // Branches win over tags, as in resolveCommit; `^{}` is the commit an annotated tag points at.
  const refs =
    ref === undefined ? ['HEAD'] : [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`];
  return new Promise((done) => {
    execFile(
      'git',
      ['ls-remote', '--', url, ...refs],
      { env: unattendedGitEnv(), timeout: REMOTE_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error?.killed) return done({ error: 'timeout' });
        if (error) return done({ error: classifyRemoteFailure(stderr) });
        const rows = new Map(
          stdout.split('\n').map((line) => [line.split('\t')[1], line.split('\t')[0]]),
        );
        const sha = refs.map((name) => rows.get(name)).find(Boolean);
        done(sha ? { sha } : { error: 'ref-missing' });
      },
    );
  });
}

const REMOTES_AT_ONCE = 2;

async function checkPack(
  ws: Workspace,
  name: string,
  pack: PackState,
  previous?: PackCheck,
): Promise<PackCheck | undefined> {
  const origin = packOrigin(ws, name, pack);
  if (!origin || origin.kind !== 'git') return undefined;
  const source = withoutUrlCredentials(pack.source);
  const checkout = resolvePackCheckoutDir(ws.root, pack.source);
  const targets = [
    { path: '.', url: source, ref: origin.ref },
    // The clone keeps the URL as declared; the recorded identity may lack a needed `.git`.
    ...(origin.submodules ?? []).map(({ path, url, ref }) => ({
      path,
      url: withoutUrlCredentials(
        (existsSync(join(checkout, path, '.git')) && gitOriginUrl(join(checkout, path))) || url,
      ),
      ref,
    })),
  ];
  const answers: Array<{ path: string; answer: RemoteAnswer }> = [];
  const queue = [...targets];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift())
      answers.push({ path: next.path, answer: await askRemote(next.url, next.ref) });
  };
  await Promise.all(Array.from({ length: REMOTES_AT_ONCE }, worker));
  const lastAttemptAt = new Date().toISOString();
  const failed = answers
    .map(({ answer }) => ('error' in answer ? answer.error : undefined))
    .find(Boolean);
  // The last good answer stays, with its age; a failure neither raises nor clears an update.
  if (failed) {
    const { remoteShas = {}, lastCheckedAt } = previous ?? {};
    return {
      ...(lastCheckedAt ? { lastCheckedAt } : {}),
      lastAttemptAt,
      state: packCheckState(origin, { remoteShas, lastCheckedAt }),
      remoteShas,
      error: failed,
    };
  }
  const remoteShas = Object.fromEntries(
    answers.flatMap(({ path, answer }) => ('sha' in answer ? [[path, answer.sha]] : [])),
  );
  return {
    lastCheckedAt: lastAttemptAt,
    lastAttemptAt,
    state: packCheckState(origin, { remoteShas, lastCheckedAt: lastAttemptAt }),
    remoteShas,
  };
}

/** Ask the remotes of the packs behind `project`, or of all packs, and store the answers. */
export async function checkPackUpdates(ws: Workspace, project?: string): Promise<void> {
  const packs = Object.entries(readState(ws)?.packs ?? {}).filter(
    ([, pack]) => project === undefined || pack.projects.includes(project),
  );
  const checks = readPackChecks();
  for (const [name, pack] of packs) {
    const check = await checkPack(ws, name, pack, checks[name]);
    if (check) checks[name] = check;
  }
  mkdirSync(dirname(checksFile()), { recursive: true });
  writeJsonAtomic(checksFile(), { version: 1, packs: checks });
}

export function shortVersion(origin: PackOrigin | undefined): string {
  if (!origin) return 'version not recorded';
  if (origin.archiveSha256) return `archive ${origin.archiveSha256.slice(0, 12)}`;
  if (!origin.installedSha) return origin.kind;
  const ref = origin.ref && FULL_SHA.test(origin.ref) ? 'pinned' : (origin.ref ?? 'default branch');
  return `${ref} @ ${origin.installedSha.slice(0, 10)}`;
}

export function describeCheck(check: PackCheck | undefined, now = Date.now()): string {
  if (!check?.lastCheckedAt)
    return check?.error ? `never checked (${check.error})` : 'never checked';
  const hours = Math.floor((now - Date.parse(check.lastCheckedAt)) / 3_600_000);
  const age =
    hours < 1
      ? 'under an hour ago'
      : hours < 48
        ? `${hours} h ago`
        : `${Math.floor(hours / 24)} days ago`;
  return `checked ${age}${check.error ? `, last attempt failed (${check.error})` : ''}`;
}

/** One doctor line per pack, from the stored check: doctor makes no network call. */
export function packVersionChecks(
  packs: Record<string, PackState>,
): Array<{ name: string; ok: boolean; warn?: boolean; detail?: string; hint?: string }> {
  const checks = readPackChecks();
  return Object.entries(packs).map(([name, pack]) => {
    const check = checks[name];
    const outdated = check && packCheckState(pack.origin, check) === 'update-available';
    const warn = Boolean(outdated || check?.error);
    const followed = pack.origin?.kind === 'git' ? `, ${describeCheck(check)}` : '';
    return {
      name: `${name} version`,
      ok: true,
      ...(warn ? { warn } : {}),
      detail: `${shortVersion(pack.origin)}${followed}${outdated ? ', update available' : ''}`,
      ...(outdated ? { hint: `farmslot project update ${pack.projects[0] ?? name}` } : {}),
    };
  });
}
