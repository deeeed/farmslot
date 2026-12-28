import { constants } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  farmPathEntries,
  type GatewayFarmPaths,
  legacyCliBinDirs,
  resolveFarmPaths,
  resolveReportedFarmPaths,
} from '@farmslot/protocol/node/farm-paths';
import { expandHome } from '@farmslot/protocol/node/farmslot-home';

import {
  emptyTarget,
  farmRootConflict,
  looseHomeDocuments,
  type MigrationHomes,
  resolveHomes,
  type SourceDirectory,
  sourceRemainder,
} from './paths-migrate-home.js';
import {
  ancestors,
  assertMovable,
  assertUnredirected,
  children,
  type ContentIdentity,
  fileLines,
  hasCode,
  info,
  type Inventory,
  within,
} from './paths-migrate-io.js';
import { inspectLinks, MoveIndex, planMove, planRelinks } from './paths-migrate-links.js';
import {
  documentStep,
  inlineStep,
  json,
  manifestStep,
  record,
  translate,
} from './paths-migrate-rewrite.js';

export interface MigrationOptions {
  home: string;
  /** Home the instance has after migration; defaults to `home`. */
  targetHome?: string;
  data?: string;
  env?: NodeJS.ProcessEnv;
  checkoutRoot?: string;
  userHome?: string;
}
export interface PathMapping {
  source: string;
  target: string;
}
export interface MoveStep extends PathMapping {
  kind: 'move';
  method: 'rename' | 'copy';
  /** Data a copy writes to the target volume. A rename writes none. */
  bytes: number;
  expected: Inventory;
  /** `expected` holds only the root and its symlinks: a rename does not read the files. */
  linksOnly?: true;
  /** New text, by relative path, of the links a rename rewrites. */
  relinks?: Record<string, string>;
  phase?: 'copy-verified';
  rollbackPhase?: 'copy-verified';
}
export interface WriteStep {
  kind: 'write';
  source?: string;
  target: string;
  /** The bytes replaced, if any. They are backed up beside the journal, not inside it. */
  before?: ContentIdentity;
  after: ContentIdentity;
  content: WriteContent;
  mode: number;
  rewrites: PathMapping[];
}
/** How to produce the new bytes again when the step runs. */
export type WriteContent =
  | { kind: 'inline'; body: string }
  | { kind: 'document'; source: string }
  | { kind: 'manifest'; inputs: string[] };
export interface SymlinkStep {
  kind: 'symlink';
  target: string;
  before: string;
  body: string;
  rewrites: PathMapping[];
}
export type MigrationStep = (MoveStep | WriteStep | SymlinkStep) & {
  status?: 'running' | 'done' | 'undone';
  backup?: string;
};
export interface MigrationPlan extends MigrationHomes {
  version: 2;
  id: string;
  /** Checkout whose runtime state migrates. */
  farmRoot: string;
  runArchiveRoot: string;
  gatewayPort: number;
  dataRoot: string;
  journal: string;
  legacy: GatewayFarmPaths;
  mappings: PathMapping[];
  stays: { path: string; reason: string }[];
  conflicts: string[];
  steps: MigrationStep[];
  createdDirs: string[];
  /** Directories a renamed home leaves empty: removed on completion, recreated by rollback. */
  sourceDirs: SourceDirectory[];
  status: 'planned' | 'applying' | 'complete' | 'rolling-back' | 'rolled-back';
}
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (record(value))
    return Object.entries(value).flatMap(([key, child]) => [key, ...strings(child)]);
  return [];
}

export async function planMigration(options: MigrationOptions): Promise<MigrationPlan> {
  const homes = resolveHomes(options);
  const { sourceHome: home, targetHome } = homes;
  const renamed = home !== targetHome;
  await assertUnredirected(home);
  await assertUnredirected(targetHome);
  if (!(await info(home))?.isDirectory()) throw new Error(`Migration home must exist: ${home}`);
  const env = options.env ?? process.env;
  let legacy = resolveFarmPaths({
    ...options,
    home,
    role: 'gateway',
    instanceConfig: null,
  });
  const next = resolveFarmPaths({
    ...options,
    home: targetHome,
    role: 'gateway',
    instanceConfig: {
      layout: 2,
      dataRoot: options.data ?? (env.FARMSLOT_DATA?.trim() || path.join(targetHome, 'data')),
    },
  });
  const id = `${new Date().toISOString().replaceAll(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const journal = path.join(next.backups, `migrate-${id}.json`);
  const plan: MigrationPlan = {
    version: 2,
    id,
    ...homes,
    farmRoot: legacy.code.checkout,
    runArchiveRoot: legacy.data.runArchive,
    gatewayPort: Number(env.GATEWAY_PORT) || 7777,
    dataRoot: next.data.root,
    journal,
    legacy,
    mappings: [],
    stays: [],
    conflicts: [],
    steps: [],
    createdDirs: [],
    sourceDirs: [],
    status: 'planned',
  };
  const rootConflict = await farmRootConflict(options, legacy, next);
  if (rootConflict) plan.conflicts.push(rootConflict);
  if (renamed && !(await emptyTarget(targetHome)))
    plan.conflicts.push(`Target home already exists and is not empty: ${targetHome}`);
  if (renamed && within(home, next.data.root))
    plan.conflicts.push(`Data root is inside the source home being renamed: ${next.data.root}`);
  if (plan.conflicts.length) return plan;
  // Paths only: each pass reads the documents it needs, so their contents never accumulate.
  const documents = new Set<string>();
  const invalid = (file: string, error: unknown) => {
    // A corrupt farm-owned document blocks apply; unrelated files never reach this parser.
    if (!(error instanceof SyntaxError)) throw error;
    plan.conflicts.push(`Invalid migration document: ${file}: ${error.message}`);
  };
  const load = async (file: string): Promise<unknown> => {
    if (!file.endsWith('.jsonl')) return json(file);
    const rows: unknown[] = [];
    for await (const row of fileLines(file))
      if (row.length) rows.push(JSON.parse(row.toString('utf8')));
    return rows;
  };
  const readDocument = async (file: string): Promise<unknown> => {
    const metadata = await info(file);
    if (!metadata?.isFile()) return undefined;
    await assertUnredirected(file);
    if (file.endsWith('.journal')) {
      // Validated row by row while its rewrite is planned.
      documents.add(file);
      return undefined;
    }
    if (!file.endsWith('.jsonl') && metadata.size > constants.MAX_STRING_LENGTH) {
      plan.conflicts.push(`Migration document is too large to parse: ${file}`);
      return undefined;
    }
    try {
      const value = await load(file);
      documents.add(file);
      return value;
    } catch (error) {
      invalid(file, error);
      return undefined;
    }
  };
  const readJsonChildren = async (root: string, jsonl = false) => {
    for (const file of await children(root))
      if (file.endsWith('.json') || (jsonl && file.endsWith('.decisions.jsonl')))
        await readDocument(file);
  };
  // Validate the pairing documents before the reporting resolver reads them synchronously.
  const retention = path.join(legacy.config, 'run-bundle-retention.json');
  const binding = path.join(legacy.state.runs, 'bundle-store.json');
  const settings = await readDocument(retention);
  const pairing = await readDocument(binding);
  const configured =
    record(settings) && record(settings.runBundleRetention)
      ? settings.runBundleRetention.storeRoot
      : undefined;
  const storeRoot = record(pairing) ? pairing.root : configured;
  if (typeof storeRoot === 'string' && path.isAbsolute(expandHome(storeRoot)))
    await readDocument(path.join(expandHome(storeRoot), 'store.json'));
  if (plan.conflicts.length) return plan;
  legacy = resolveReportedFarmPaths({ ...options, home, role: 'gateway', instanceConfig: null });
  plan.legacy = legacy;
  plan.runArchiveRoot = legacy.data.runArchive;
  const add = (source: string, target: string) => {
    source = path.resolve(source);
    target = path.resolve(target);
    if (source === target) {
      plan.stays.push({ path: source, reason: 'Already at the layout-2 path' });
      return;
    }
    const prior = plan.mappings.find((entry) => entry.source === source);
    if (prior) {
      if (prior.target !== target) plan.conflicts.push(`Source has two targets: ${source}`);
      return;
    }
    plan.mappings.push({ source, target });
  };
  const skip = new Set([
    'home',
    'config',
    'backups',
    'templateProjects',
    'code.checkout',
    'code.node',
    'code.templateNode',
    'code.agentRuntimeScripts',
    'code.bin',
    'data.root',
    'state.backlog',
    'state.assessmentArtifacts',
    'state.extraLogDirs',
    'state.gatewayLock',
    'state.tmp',
  ]);
  const targetEntries = new Map(farmPathEntries(next));
  for (const [key, source] of farmPathEntries(legacy)) {
    const target = targetEntries.get(key);
    if (!skip.has(key) && target) add(source, target);
  }
  for (const kind of ['reports', 'evaluations', 'inputs'])
    add(
      path.join(home, `assessment-${kind}`),
      path.join(next.state.assessmentArtifacts, `assessment-${kind}`),
    );
  for (const name of ['gateway.pid', 'node.pid'])
    add(path.join(home, name), path.join(next.state.nodeLink, name));
  for (const name of ['gateway.log', 'node.log'])
    add(path.join(home, name), path.join(next.state.logs, name));
  // Additional logs have no indexed layout-2 counterpart; retain every root separately.
  legacy.state.extraLogDirs.forEach((source, index) =>
    add(source, path.join(next.state.logs, `legacy-${index}`)),
  );
  add(legacy.backups, next.backups);
  // Config/credentials were loose files in the selected home. Never move the home itself.
  const reserved = new Set(['config', 'state', 'data', 'code', 'backups']);
  for (const name of await readdir(home)) {
    const source = path.join(home, name);
    if (renamed && reserved.has(name))
      add(
        source,
        name === 'backups' ? path.join(next.backups, 'source-home') : path.join(targetHome, name),
      );
    if (reserved.has(name) || plan.mappings.some((entry) => within(source, entry.source))) continue;
    add(source, path.join(next.config, name));
  }
  plan.stays.push({
    path: legacy.code.checkout,
    reason:
      'Operator and slot checkouts, including their .farmslot-runtime, stay in place; deploy code separately',
  });
  plan.stays.push({
    path: legacy.state.tmp,
    reason: 'Shared legacy prepare scratch is not owned by one instance',
  });

  if (renamed) for (const file of await looseHomeDocuments(home)) await readDocument(file);
  // Explicit ownership allowlist. Never recurse into checkouts, task evidence or backups.
  await readJsonChildren(legacy.pool);
  for (const project of await children(legacy.projects))
    if ((await info(project))?.isDirectory() && !(await info(project))?.isSymbolicLink())
      await readDocument(path.join(project, 'project.json'));
  await readDocument(path.join(legacy.config, 'git-identity.json'));
  await readDocument(path.join(legacy.config, 'provider-accounts.json'));
  await readDocument(legacy.state.backlogFile);
  await readDocument(legacy.state.dispatchQueue);
  await readDocument(legacy.state.statusFile);
  await readJsonChildren(legacy.state.workGraphs);
  for (const role of ['gateway', 'node'])
    await readJsonChildren(path.join(legacy.state.sources, role, 'receipts'));
  await readJsonChildren(path.join(legacy.state.sources, 'runtime-settings'));
  await readJsonChildren(legacy.state.runs, true);
  await readJsonChildren(path.join(legacy.state.runs, 'archive'), true);
  await readJsonChildren(path.join(legacy.state.runs, 'machine-parking-batches'));
  const acceptanceLinks = path.join(legacy.state.runs, 'retained-acceptance-links');
  await readJsonChildren(acceptanceLinks);
  await readJsonChildren(path.join(legacy.state.reviewWorkspaceSupport, 'admissions'));
  // These are operational records, not the frozen task/support bundles beside them.
  const reviewRoots = new Set([
    legacy.state.reviewWorkspaces,
    ...(await children(legacy.state.reviewWorkspaces)),
  ]);
  // Node-scoped and explicitly configured allocators publish their actual root in the Run binding.
  for (const file of documents) {
    if (![legacy.state.runs, path.join(legacy.state.runs, 'archive')].includes(path.dirname(file)))
      continue;
    const value = await load(file);
    if (
      record(value) &&
      record(value.reviewWorkspace) &&
      typeof value.reviewWorkspace.checkoutPath === 'string' &&
      path.isAbsolute(value.reviewWorkspace.checkoutPath)
    )
      reviewRoots.add(path.resolve(value.reviewWorkspace.checkoutPath, '../../..'));
  }
  for (const root of reviewRoots)
    for (const operation of await children(path.join(root, 'operations')))
      await readDocument(path.join(operation, 'operation.json'));
  for (const root of [
    legacy.state.nativeSessions,
    ...(await children(path.join(legacy.state.nativeSessions, 'nodes'))),
  ])
    for (const file of await children(path.join(root, 'sessions')))
      if (file.endsWith('.journal')) await readDocument(file);
  for (const task of await children(path.join(legacy.state.runs, 'review-workspace-tasks')))
    await readDocument(path.join(task, 'snapshot.json'));
  await readDocument(path.join(legacy.data.runBundles, 'store.json'));
  await readJsonChildren(path.join(legacy.data.runBundles, 'availability'));
  for (const pin of await children(legacy.state.taskPins))
    if ((await info(pin))?.isDirectory() && !(await info(pin))?.isSymbolicLink())
      await readDocument(path.join(pin, 'provenance.json'));

  const slotRoots: string[] = [];
  for (const file of documents) {
    if (path.dirname(file) !== legacy.pool) continue;
    const pool = await load(file);
    if (!record(pool) || !Array.isArray(pool.slots)) continue;
    for (const slot of pool.slots)
      if (record(slot) && typeof slot.repo === 'string') {
        const repo = expandHome(slot.repo);
        if (path.isAbsolute(repo)) {
          slotRoots.push(repo);
          plan.stays.push({ path: repo, reason: 'Slot checkout and its runtime stay in place' });
        }
      }
  }
  const archives = new Set([
    path.resolve(legacy.data.runArchive),
    resolveFarmPaths({
      ...options,
      home,
      role: 'gateway',
      instanceConfig: null,
      env: { ...env, FARMSLOT_RUN_ARCHIVE_ROOT: undefined },
    }).data.runArchive,
  ]);
  for (const file of [...documents]) {
    if (
      ![
        legacy.state.runs,
        path.join(legacy.state.runs, 'archive'),
        path.join(legacy.data.runBundles, 'availability'),
      ].includes(path.dirname(file))
    )
      continue;
    const value = await load(file);
    const manifestLinks = new Set(
      record(value) && Array.isArray(value.links)
        ? value.links.flatMap((link) =>
            record(link) && link.label === 'Storage archive' && typeof link.url === 'string'
              ? [link.url]
              : [],
          )
        : [],
    );
    for (let location of strings(value)) {
      const manifestLink = manifestLinks.has(location);
      if (location.startsWith('file://')) location = fileURLToPath(location);
      if (!path.isAbsolute(location)) continue;
      if (manifestLink && location.endsWith('/manifest.json')) {
        const candidate = await info(location);
        if (candidate?.isFile()) {
          const manifest = await readDocument(location);
          if (
            record(manifest) &&
            typeof manifest.runId === 'string' &&
            Array.isArray(manifest.entries)
          )
            archives.add(path.dirname(path.dirname(location)));
        }
      }
      const media = location.indexOf('/run-bundle-media/');
      if (media >= 0) archives.add(location.slice(0, media));
    }
  }
  for (const archive of archives) {
    add(archive, next.data.runArchive);
    for (const run of await children(archive))
      if ((await info(run))?.isDirectory() && !(await info(run))?.isSymbolicLink())
        await readDocument(path.join(run, 'manifest.json'));
  }
  // Task receipts outside owned farm roots are historical evidence, even when a pin names them.
  for (const file of [...documents]) {
    if (
      path.dirname(path.dirname(file)) !== legacy.state.taskPins ||
      path.basename(file) !== 'provenance.json'
    )
      continue;
    const value = await load(file);
    if (record(value) && typeof value.taskDir === 'string') {
      const receipt = path.resolve(
        expandHome(value.taskDir),
        'artifacts',
        'harness-provenance.json',
      );
      const owned =
        !slotRoots.some((root) => within(root, receipt)) &&
        (within(home, receipt) || plan.mappings.some(({ source }) => within(source, receipt)));
      if (!owned) {
        plan.stays.push({ path: receipt, reason: 'historical receipt outside farm roots' });
      } else if (![...archives].some((root) => within(root, receipt))) await readDocument(receipt);
    }
  }
  // Recorded slot ownership overrides loose home configuration, including equal-root mappings.
  plan.mappings = plan.mappings.filter(
    ({ source }) => !slotRoots.some((root) => within(root, source)),
  );
  for (const source of slotRoots) plan.mappings.push({ source, target: source });
  // This registry is addressed by the absolute task directory, not just its Run ID.
  // A renamed home also redirects references to anything below it that no longer exists.
  const homeMapping = renamed ? [{ source: home, target: targetHome }] : [];
  const bySource = (a: PathMapping, b: PathMapping) => b.source.length - a.source.length;
  const orderedMappings = [...plan.mappings, ...homeMapping].sort(bySource);
  for (const file of documents) {
    if (path.dirname(file) !== acceptanceLinks) continue;
    const value = await load(file);
    if (record(value) && typeof value.taskDir === 'string') {
      const taskDir = translate(value.taskDir, orderedMappings);
      if (taskDir !== value.taskDir)
        add(
          file,
          path.join(
            translate(acceptanceLinks, orderedMappings),
            createHash('sha256').update(taskDir).digest('hex') + '.json',
          ),
        );
    }
  }
  plan.mappings.sort(bySource);
  // Drop descendants whose parent move already preserves the relative destination.
  const roots = plan.mappings.filter(
    (entry) =>
      !plan.mappings.some(
        (parent) =>
          parent !== entry &&
          within(parent.source, entry.source) &&
          parent.target + entry.source.slice(parent.source.length) === entry.target,
      ),
  );
  // The home itself never moves as one tree; its contents do.
  plan.mappings.push(...homeMapping);
  plan.mappings.sort(bySource);
  // Inner destinations first: a directory that also receives other trees is then split.
  roots.sort((a, b) => b.target.length - a.target.length);
  const moveTargets = new Set<string>();
  const manifests = new Map<string, string[]>();
  const move = async (source: string, target: string): Promise<void> => {
    if (slotRoots.some((root) => within(root, source))) return;
    const value = await info(source);
    if (!value) return;
    if (source === target) return;
    if (within(source, target) || within(target, source)) {
      plan.conflicts.push(`Overlapping move: ${source} -> ${target}`);
      return;
    }
    try {
      await assertMovable(source, target);
    } catch (error) {
      plan.conflicts.push(String(error));
      return;
    }
    // Inspect both archive roots before planning whole-tree moves, so overlapping
    // directories merge by child and payload collisions are refused before mutation.
    const archiveRoot = [...archives].find((root) => within(root, source));
    const sharedArchiveDir =
      value.isDirectory() &&
      archiveRoot &&
      (
        await Promise.all(
          [...archives]
            .filter((root) => root !== archiveRoot)
            .map((root) => info(path.join(root, path.relative(archiveRoot, source)))),
        )
      ).some(Boolean);
    // Split trees around independently mapped children and merged manifests.
    const split =
      sharedArchiveDir ||
      roots.some((entry) => entry.source !== source && within(source, entry.source)) ||
      target === next.backups ||
      slotRoots.some((root) => within(source, root)) ||
      !!(await info(target)) ||
      moveTargets.has(target) ||
      manifestParents.has(source);
    if (value.isDirectory() && split) {
      const names = (await readdir(source)).sort();
      if (!names.length && sharedArchiveDir) {
        plan.conflicts.push(`Target exists: ${source} -> ${target}`);
        return;
      }
      for (const name of names) {
        const child = path.join(source, name);
        if (roots.some((entry) => entry.source === child)) continue;
        if (!manifestSources.has(child)) await move(child, path.join(target, name));
      }
      return;
    }
    if ((await info(target)) || moveTargets.has(target)) {
      plan.conflicts.push(`Target exists: ${source} -> ${target}`);
      return;
    }
    plan.steps.push(await planMove({ source, target }));
    for (const parent of ancestors(target)) moveTargets.add(parent);
  };
  // Archive manifests are moved to the journal directory, then combined without deduplication.
  for (const archive of archives)
    for (const file of documents) {
      if (!within(archive, file) || path.basename(file) !== 'manifest.json') continue;
      const value = await load(file);
      if (record(value) && typeof value.runId === 'string' && Array.isArray(value.entries)) {
        if (
          !/^[A-Za-z0-9_-]+$/.test(value.runId) ||
          path.basename(path.dirname(file)) !== value.runId
        ) {
          plan.conflicts.push(`Invalid archive manifest: ${file}`);
          continue;
        }
        const target = path.join(next.data.runArchive, value.runId, 'manifest.json');
        const group = manifests.get(target) ?? [];
        if (!group.includes(file)) group.push(file);
        manifests.set(target, group);
      }
    }
  const manifestSources = new Set([...manifests.values()].flat());
  const manifestParents = new Set([...manifestSources].flatMap((file) => [...ancestors(file)]));
  // Handle all leaves of archive roots; ordinary roots can use whole-tree renames.
  for (const entry of roots) {
    if (archives.has(entry.source)) {
      if (entry.source === entry.target) {
        plan.stays.push({
          path: entry.source,
          reason: 'External volume already under the data root',
        });
        continue;
      }
      if (await info(entry.source))
        for (const name of (await readdir(entry.source)).sort()) {
          const child = path.join(entry.source, name);
          if (!manifestSources.has(child)) await move(child, path.join(entry.target, name));
        }
    } else await move(entry.source, entry.target);
  }
  let manifestIndex = 0;
  for (const [target, group] of manifests) {
    const inputs: PathMapping[] = [];
    for (const source of group) {
      const merged = path.join(journal.slice(0, -5), 'archive-manifests', `${manifestIndex}.json`);
      const moved = source !== target;
      if (moved) manifestIndex++;
      if (moved) await move(source, merged);
      inputs.push({ source, target: moved ? merged : target });
    }
    plan.steps.push(await manifestStep(target, inputs, plan));
  }
  for (const source of documents) {
    if (manifestSources.has(source) || [...archives].some((root) => within(root, source))) continue;
    try {
      const step = await documentStep(source, plan);
      if (step) plan.steps.push(step);
    } catch (error) {
      invalid(source, error);
    }
  }
  // Bin entries stay in place, but links into trees we actually move must follow them.
  for (const bin of legacyCliBinDirs(options.userHome))
    for (const link of await children(bin)) {
      if (!(await info(link))?.isSymbolicLink()) continue;
      await assertUnredirected(path.dirname(link));
      let resolved: string;
      try {
        resolved = await realpath(link);
      } catch (error) {
        // An unrelated broken link has no resolved target in a moved source.
        if (['ENOENT', 'ELOOP', 'ENOTDIR'].some((code) => hasCode(error, code))) continue;
        throw error;
      }
      const owner = plan.steps.find(
        (step) => step.kind === 'move' && within(step.source, resolved),
      );
      if (!owner || owner.kind !== 'move') continue;
      const before = await readlink(link);
      const body = translate(resolved, plan.mappings);
      plan.steps.push({
        kind: 'symlink',
        target: link,
        before,
        body,
        rewrites: [{ source: before, target: body }],
      });
    }
  // Commit the layout only after all durable references point to their new owners.
  plan.steps.push(
    await inlineStep(
      path.join(next.config, 'instance.json'),
      JSON.stringify({ layout: 2, name: next.instance, dataRoot: next.data.root }, null, 2) + '\n',
    ),
  );
  for (const entry of plan.mappings)
    if (entry.source === entry.target || within(next.data.root, entry.source))
      plan.stays.push({ path: entry.source, reason: 'External data already under the data root' });
  let moves = new MoveIndex(plan);
  if (renamed && !plan.conflicts.length) {
    const remainder = await sourceRemainder(home, moves, [...slotRoots, legacy.code.checkout]);
    plan.sourceDirs = remainder.directories;
    plan.conflicts.push(...remainder.conflicts);
    moves = new MoveIndex(plan);
  }
  const { refused, broken } = await inspectLinks(moves, home);
  plan.conflicts.push(...refused);
  for (const link of broken)
    plan.stays.push({
      path: link.path,
      reason: `Warning: symlink was already broken and keeps its text (missing ${link.missing})`,
    });
  if (!refused.length) await planRelinks(moves);
  return plan;
}
