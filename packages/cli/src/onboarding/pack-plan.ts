// onboarding/pack-plan.ts: describe what applying staged pack content would do. Runs no pack code.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';

import type {
  PackOrigin,
  ProjectPlanCommit,
  ProjectPlanFile,
  ProjectPlanScript,
} from '@farmslot/protocol';

import { type PackProject, projectName } from './pack.js';
import type { PackContent } from './pack-compare.js';
import { type PackSnapshot, subtree } from './pack-files.js';
import { describeCommitMove } from './pack-git.js';
import { withoutCredentialsIn } from './pack-source.js';
import type { StagedPack } from './pack-stage.js';
import type { PackUpdate } from './pack-sync.js';

export function planCommits(
  staged: StagedPack,
  installed: PackOrigin | undefined,
): ProjectPlanCommit[] {
  const { commits, origin, dir } = staged;
  if (!commits || !origin.sourceUrl) return [];
  const before = new Map((installed?.submodules ?? []).map((sub) => [sub.path, sub.sha]));
  const pack = describeCommitMove(dir, '.', origin.sourceUrl, installed?.installedSha, commits.sha);
  // A tag that names another commit was moved, even when the new one contains the old.
  const tagMoved = commits.tag && installed?.ref === origin.ref && pack.from !== pack.to;
  return [
    tagMoved && pack.from ? { ...pack, rewritten: true } : pack,
    ...commits.submodules.map((sub) =>
      describeCommitMove(join(dir, sub.path), sub.path, sub.url, before.get(sub.path), sub.sha),
    ),
  ];
}

interface PackCommand {
  when: string;
  command: string;
  /** Where relative file names in the command start, inside the pack. */
  root: string;
}

/** Every command the pack makes this machine run, now or later in the life of a slot. */
function packCommands(
  { pack, tree }: PackSnapshot,
  projects: readonly PackProject[],
): PackCommand[] {
  return [
    ...Object.entries(pack.hooks ?? {}).map(([when, command]) => ({ when, command, root: '' })),
    ...projects.flatMap((proj) => {
      const name = projectName(proj);
      const json = tree.get(`${proj.dir}/project.json`);
      const { hooks = {} } = (Buffer.isBuffer(json) ? JSON.parse(json.toString('utf-8')) : {}) as {
        hooks?: Record<string, unknown>;
      };
      const setup = `setup/${proj.platform}.sh`;
      return [
        { when: `${name} setup`, command: `bash ${setup}`, root: `${proj.dir}/` },
        ...Object.entries(hooks).flatMap(([when, command]) =>
          typeof command === 'string' && command.trim()
            ? [{ when: `${name} ${when}`, command, root: `${proj.dir}/` }]
            : [],
        ),
      ];
    }),
  ];
}

/** The file a path opens, through any links in the pack. Undefined when the pack has none there. */
function contentAt(tree: PackSnapshot['tree'], path: string, hops = 0): Buffer | undefined {
  const parts = path.split('/');
  for (let depth = 1; depth <= parts.length; depth++) {
    const at = parts.slice(0, depth).join('/');
    const content = tree.get(at);
    if (typeof content === 'string') {
      const target = posix.join(posix.dirname(at), content.slice('symlink:'.length));
      return hops < 16
        ? contentAt(tree, [target, ...parts.slice(depth)].join('/'), hops + 1)
        : undefined;
    }
    if (content) return depth === parts.length ? content : undefined;
  }
  return undefined;
}

/** Pack files a command names, following `{{project_dir}}/x` and plain relative paths. */
function namedFiles(tree: PackSnapshot['tree'], { command, root }: PackCommand) {
  const words = command
    .split(/[\s"'`;&|()<>=]+/)
    .map((word) => word.replace(/^\{\{[^}]*\}\}\//, '').replace(/^\.\//, ''));
  return [...new Set(words)].flatMap((word) => {
    const content = word ? contentAt(tree, root + word) : undefined;
    return content ? [{ path: root + word, content: content.toString('utf-8') }] : [];
  });
}

export function planScripts(
  upstream: PackSnapshot,
  base: PackSnapshot | undefined,
  projects: readonly PackProject[],
): ProjectPlanScript[] {
  const describe = (snapshot: PackSnapshot) =>
    packCommands(snapshot, projects).map((entry) => ({
      ...entry,
      files: namedFiles(snapshot.tree, entry),
    }));
  const known = new Map(
    (base ? describe(base) : []).map((entry) => [entry.when, JSON.stringify(entry)]),
  );
  return describe(upstream).map((entry) => ({
    when: entry.when,
    command: entry.command,
    changed: known.get(entry.when) !== JSON.stringify(entry),
    files: entry.files,
  }));
}

const MAX_DIFF_CHARS = 20_000;

/** Unified diffs from the local copy to the pack's, in one Git call for all files. */
function diffFiles(
  pairs: Array<{ path: string; local?: PackContent; upstream?: PackContent }>,
): Map<string, string> {
  const diffs = new Map<string, string>();
  if (pairs.length === 0) return diffs;
  const root = mkdtempSync(join(tmpdir(), 'pack-diff-'));
  try {
    pairs.forEach(({ local, upstream }, index) => {
      for (const [side, content] of [
        ['local', local],
        ['pack', upstream],
      ] as const) {
        const file = join(root, side, String(index));
        mkdirSync(dirname(file), { recursive: true });
        if (content !== undefined) writeFileSync(file, content);
      }
    });
    const result = spawnSync(
      'git',
      ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-prefix', 'local', 'pack'],
      { cwd: root, encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024 },
    );
    for (const part of result.stdout.split(/^(?=diff --git )/m).filter(Boolean)) {
      const index = Number(/^diff --git (?:local|pack)\/(\d+) /.exec(part)?.[1]);
      const hunk = part.search(/^@@ /m);
      if (!pairs[index] || hunk < 0) continue;
      // An installed repo_url may hold a token. Anything else is shown as it is, to be reviewed.
      const body = part.slice(hunk).replace(/^.*"repo_url".*$/gm, withoutCredentialsIn);
      diffs.set(
        pairs[index].path,
        body.length > MAX_DIFF_CHARS ? `${body.slice(0, MAX_DIFF_CHARS)}\n(diff cut)\n` : body,
      );
    }
    return diffs;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function planFiles({ projects, resolutions, upstream }: PackUpdate): ProjectPlanFile[] {
  const files = projects.flatMap((proj) => {
    const name = projectName(proj);
    const resolution = resolutions.get(name);
    if (!resolution) return [];
    const theirs = subtree(upstream.tree, proj.dir);
    return resolution.files.map((file) => ({
      path: `projects/${name}/${file.rel}`,
      change: file.change,
      keys: file.keys,
      local: resolution.local.get(file.rel),
      upstream: theirs.get(file.rel),
    }));
  });
  const diffs = diffFiles(files.filter(({ change }) => change === 'edit' || change === 'conflict'));
  return files.map(({ path, change, keys }) => ({
    path,
    change,
    ...(keys ? { keys } : {}),
    ...(diffs.has(path) ? { diff: diffs.get(path) } : {}),
  }));
}

/** Digest of what a plan was made from: new content, installed record and every compared local file. */
export function planDigest(update: PackUpdate, context: unknown): string {
  const hash = createHash('sha256');
  const { origin } = update.staged;
  hash.update(
    JSON.stringify([
      context,
      update.hash,
      origin.installedSha,
      origin.submodules,
      origin.archiveSha256,
    ]),
  );
  for (const [name, { local, files }] of update.resolutions) {
    hash.update(JSON.stringify([name, files]));
    for (const [rel, content] of [...local].sort(([a], [b]) => (a < b ? -1 : 1))) {
      hash.update(`\0${rel}\0${typeof content}\0`);
      hash.update(createHash('sha256').update(content).digest());
    }
  }
  return hash.digest('hex').slice(0, 32);
}
