// node-support/ensure.ts — keep a slot's node support bundle current with the
// gateway's own tree.
//
// Remote slots run project hooks and the runner installer from a content-hashed
// bundle under ~/farmslot-node/support/<hash>; the slot's
// <runtimeDir>/.observability/node-support-hash names the bundle its launch
// commands use. Prepare used to be the only writer, so a gateway-side change to
// scripts/ (2026-09-14: the Grok trust seeding in the runner installer) left every
// slot prepared earlier on a bundle that could not launch the runner. Every
// launch path now calls ensureNodeSupportBundle first, which is a no-op when the
// slot already points at the current bundle.
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';

import { FILE_TRANSFER_CHUNK_MAX_BYTES } from '@farmslot/protocol';
import {
  packMachineNames,
  validatePackBytesPortability,
} from '@farmslot/protocol/node/pack-portability';
import { currentProjectSources, poolDirectory, projectsDirectory } from '@farmslot/slot-config';

import { execOnSlot, type ExecOnSlotOptions, type ExecResult } from '../core/exec.js';
import {
  farmslotRoot,
  isLocal,
  loadProjectVars,
  type ProjectVars,
  type RawProjectJson,
  slotFileExists,
  slotReadFile,
  type SlotVars,
  slotWriteFile,
  slotWriteFiles,
} from '../core/index.js';
import { shellExpressionForRemotePath } from '../core/remote-paths.js';
import { farmPathsForSlot, farmslotDirForSlot } from '../fleet/farm-paths.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { validateProjectPackPortability } from '../host-services/pack-portability.js';
import { pinnedSupportFilesUnder } from '../runners/pinned-runner-observability.js';
import {
  nodeSupportHashPath,
  nodeSupportSelectionCommand,
  PINNED_RUNNER_OBSERVABILITY_FILES,
  pinnedRunnerObservabilityRoot,
  RUNNER_OBSERVABILITY_BUNDLE_HASH,
  RUNNER_OBSERVABILITY_SUPPORT_PATHS,
} from '../runners/runner-observability.js';

import {
  buildNodeSupportActivationCommand,
  NODE_SUPPORT_READER_RETAIN_MS,
  type NodeSupportRetentionReferences,
  nodeSupportRetentionReferences,
} from './activation.js';
import {
  collectSupportFiles,
  nodeSupportBundleBytes,
  type NodeSupportFile,
  supportHash,
} from './files.js';
import { resolveNodeSupportPaths } from './paths.js';
import {
  buildNodeSupportPublishCommand,
  buildNodeSupportVerifyCommand,
} from './publish-command.js';
import {
  notifyNodeSupportSelectionEnded,
  notifyNodeSupportSelectionStarted,
} from './selection-events.js';

export interface NodeSupportBundleState {
  /** Directory the slot's hook and installer commands resolve against. */
  supportDir: string;
  /** Content hash of the bundle; equals farmslotRoot's for local slots (no bundle). */
  hash: string | null;
  /** True when this call published the bundle to the node. */
  published: boolean;
  /** Farm-relative paths the bundle carries (`scripts`, `projects/<name>/...`). */
  paths: string[];
}

export type NodeSupportStep = (name: string, detail: string) => void;

/**
 * Where a delivery stands, updated as it runs: what a caller that stops waiting
 * reports. Bytes count the bundle's file contents, the part the upload sends.
 */
export interface NodeSupportDeliveryProgress {
  phase: string;
  sentBytes: number;
  totalBytes: number;
}

/**
 * Bundle contents per `fs.writeFiles` request. Sent in pieces so a delivery
 * can say how much is left and every base64 JSON frame fits inside
 * `NODE_LINK_LIMITS.frameBytes` (1 MiB) on node-link sockets; each piece lands
 * in the private incoming directory, which is only published once every piece
 * arrived and verified.
 */
export const NODE_SUPPORT_UPLOAD_CHUNK_BYTES = FILE_TRANSFER_CHUNK_MAX_BYTES;

/** Slot I/O the sync runs through; injectable so tests can pin the protocol. */
export interface NodeSupportIo {
  exec: typeof execOnSlot;
  fileExists: typeof slotFileExists;
  readFile: typeof slotReadFile;
  writeFile: typeof slotWriteFile;
  writeFiles: typeof slotWriteFiles;
  /** The same selected-slot and live-run inventory, injectable with the node I/O. */
  retentionReferences?: (vars: SlotVars) => Promise<NodeSupportRetentionReferences>;
  /** Test seam: how long a delivery through this I/O may take (remote-command's deadline). */
  deliveryDeadlineMs?: number;
}

const defaultIo: NodeSupportIo = {
  exec: execOnSlot,
  fileExists: slotFileExists,
  readFile: slotReadFile,
  writeFile: slotWriteFile,
  writeFiles: slotWriteFiles,
};

function pathWithin(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootPath, candidatePath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export async function loadProjectVarsIfAny(projectName: string): Promise<ProjectVars | undefined> {
  try {
    return await loadProjectVars(projectName);
  } catch (error) {
    // A slot without project config has no hooks or installer to bundle; the
    // caller's launch falls back to the node install as before. Anything other
    // than a missing config is a real problem and must not be silent.
    if (!/not found/i.test((error as Error).message)) throw error;
    return undefined;
  }
}

/**
 * A node's hosted task init selects the gateway's template from the bundle's
 * pack, so the bundle carries the pack's templates and every template source
 * rooted inside the pack. A path the pack does not have is left out.
 */
function hostedTaskTemplatePaths(projectName: string, projectJson: RawProjectJson): string[] {
  const roots = ['templates'];
  for (const source of projectJson.execution_templates?.sources ?? [])
    if (typeof source.root.projectPath === 'string') roots.push(source.root.projectPath);
  return roots
    .map((root) => path.posix.join('projects', projectName, root))
    .filter(
      (relative) =>
        relative.startsWith(`projects/${projectName}/`) &&
        existsSync(path.join(farmslotRoot(), relative)),
    );
}

/** Farm-relative paths a project's bundle carries: its config refs, its templates and the runner installer. */
export function nodeSupportBundlePaths(projectName: string, projectJson: RawProjectJson): string[] {
  const { paths: hookSupportPaths } = resolveNodeSupportPaths(
    projectName,
    projectJson,
    farmslotRoot(),
  );
  const supportPaths = [...hookSupportPaths];
  for (const requiredPath of [
    'scripts/write-runtime-context.sh',
    'scripts/lib/resolve-farmslot-cli.sh',
    ...(projectJson.execution_templates?.sources?.some((source) => source.root.env)
      ? [path.posix.join('projects', projectName, 'project.json')]
      : []),
    ...hostedTaskTemplatePaths(projectName, projectJson),
    ...RUNNER_OBSERVABILITY_SUPPORT_PATHS,
  ]) {
    if (
      !supportPaths.some(
        (supportPath) => supportPath === requiredPath || requiredPath.startsWith(`${supportPath}/`),
      )
    ) {
      supportPaths.push(requiredPath);
    }
  }
  return supportPaths.sort();
}

/** What a bundle collection read: when none of it changed, collecting again gives the same bundle. */
export interface NodeSupportBundleInputs {
  /** Configured external catalog bindings, without serializing values into the bundle. */
  environment?: Record<string, string | undefined>;
  /**
   * Support files, the support directories walked and the pack directories, read through links
   * as the collection reads them: an added or removed file changes a directory.
   */
  followed: string[];
  /** Pack-owned files (`PackCheckInputs`), stamped as they are: a link as a link. */
  exact: string[];
  /** Ownership rules and their directories, which may be absent until they appear. */
  optional: string[];
  /** The pool machine names the packs were checked against. */
  machines: string[];
}

/** Read and hash the bundle's files from this gateway's tree. */
export async function collectNodeSupportBundle(projectName: string, supportPaths: string[]) {
  const projects = new Set([
    projectName,
    ...supportPaths.filter((p) => p.startsWith('projects/')).map((p) => p.split('/')[1]),
  ]);
  const machines = packMachineNames(poolDirectory());
  // One project at a time, in insertion order: the primary pack's failure surfaces first.
  const portabilityErrors: string[] = [];
  const inputs: NodeSupportBundleInputs = { followed: [], exact: [], optional: [], machines };
  for (const name of projects) {
    const checked = await validateProjectPackPortability(
      path.join(projectsDirectory(), name),
      `projects/${name}`,
      machines,
    );
    portabilityErrors.push(...checked.errors);
    inputs.exact.push(...checked.inputs.files);
    // Through links: a pack root may be one. The walk descends real directories only.
    inputs.followed.push(...checked.inputs.directories);
    // A rule deleted or added changes its directory too (`.git/info` has no other input).
    inputs.optional.push(...checked.inputs.rules, ...checked.inputs.rules.map(path.dirname));
  }
  if (portabilityErrors.length)
    throw new Error(`Project pack is not portable:\n${portabilityErrors.join('\n')}`);
  const farmslotRootRealPath = await realpath(farmslotRoot());
  // Never read from the checkout, which may have moved under the running gateway.
  const pinned = pinnedSupportFilesUnder(supportPaths, PINNED_RUNNER_OBSERVABILITY_FILES);
  const files: NodeSupportFile[] = (
    await Promise.all(
      supportPaths.map(async (supportPath) => {
        if (pinned.has(supportPath)) return [];
        const sourcePath = path.join(farmslotRoot(), supportPath);
        const sourceRealPath = await realpath(sourcePath);
        if (!pathWithin(farmslotRootRealPath, sourceRealPath)) {
          throw new Error(`Node support path escapes Farmslot root: ${supportPath}`);
        }
        return collectSupportFiles(sourcePath, supportPath, inputs.followed, pinned);
      }),
    )
  ).flat();
  for (const file of files) inputs.followed.push(path.join(farmslotRoot(), file.relativePath));
  files.push(...pinned.values());
  const { collectExternalTemplateCatalog } = await import('./template-catalog.js');
  for (const name of projects) {
    const project = await loadProjectVarsIfAny(name);
    if (project) files.push(...(await collectExternalTemplateCatalog(project, inputs)));
  }
  const shippedErrors = files.flatMap((file) => {
    if (!file.relativePath.startsWith('projects/')) return [];
    return validatePackBytesPortability(
      file.relativePath,
      Buffer.from(file.contentBase64, 'base64'),
      machines,
    );
  });
  if (shippedErrors.length)
    throw new Error(`Project support is not portable:\n${shippedErrors.join('\n')}`);
  const manifest = {
    version: 1,
    project: projectName,
    hash: supportHash(files),
    paths: supportPaths,
    fileCount: files.length,
    files: files.map((file) => ({
      path: file.relativePath,
      sha256: file.sha256,
      mode: file.mode.toString(8).padStart(3, '0'),
      size: file.size,
    })),
  };
  return { files, manifest, inputs };
}

/** Where a bundle lives on a node. */
function nodeSupportDir(vars: SlotVars, hash: string): string {
  return path.posix.join(farmPathsForSlot(vars).code.support, hash);
}

/**
 * Make sure `vars`' slot runs its hooks and runner installer from the bundle
 * that matches this gateway's tree. Local slots use the checkout directly.
 * Returns null when the slot has no project config.
 */
export async function ensureNodeSupportBundle(
  vars: SlotVars,
  runtimeDir: string,
  options: {
    step?: NodeSupportStep;
    projectVars?: ProjectVars;
    io?: NodeSupportIo;
    /**
     * `full` re-checks every bundled file's checksum (prepare). `presence`, the
     * launch default, checks that the manifest and the runner installer files
     * exist; a matching manifest over missing files is reported, never used.
     */
    verify?: 'full' | 'presence';
    /** False for read-only prerequisites: preserve the slot's launch selection. */
    selectSlot?: boolean;
    /** The bundle already read for this project; reused when its paths still match. */
    collected?: Pick<Awaited<ReturnType<typeof collectNodeSupportBundle>>, 'files' | 'manifest'>;
    /** Updated with the delivery's phase and bytes sent. */
    progress?: NodeSupportDeliveryProgress;
    /** Contents per upload request; NODE_SUPPORT_UPLOAD_CHUNK_BYTES unless a test needs pieces. */
    uploadChunkBytes?: number;
  } = {},
): Promise<NodeSupportBundleState | null> {
  if (currentProjectSources() ?? options.projectVars?.sourceContext) {
    // Local runners install from the bytes this gateway started with, not its live checkout.
    pinnedRunnerObservabilityRoot();
    // No copied pack bundle is admitted. The service deployment still owns framework scripts.
    return {
      supportDir: farmslotDirForSlot(vars),
      hash: null,
      published: false,
      paths: ['scripts'],
    };
  }
  const step = options.step ?? (() => {});
  const io = options.io ?? defaultIo;
  const progress = options.progress ?? { phase: '', sentBytes: 0, totalBytes: 0 };
  progress.phase = 'reading the bundle';
  const verifyMode = options.verify ?? 'presence';
  const projectVars = options.projectVars ?? (await loadProjectVarsIfAny(vars.projectName));
  if (!projectVars) return null;
  const supportPaths = nodeSupportBundlePaths(vars.projectName, projectVars.projectJson);
  if (isLocal(vars.host, vars.machine) && !usesNodeLink(vars.machine)) {
    // Local runners install from the bytes this gateway started with, not its live checkout.
    pinnedRunnerObservabilityRoot();
    step('support', 'Using local node support source');
    return { supportDir: farmslotRoot(), hash: null, published: false, paths: supportPaths };
  }

  const { files, manifest } =
    options.collected && options.collected.manifest.paths.join('\0') === supportPaths.join('\0')
      ? options.collected
      : await collectNodeSupportBundle(vars.projectName, supportPaths);
  // Collection ships the pinned runner support; a bundle handed in from elsewhere must too.
  const runnerHash = supportHash(
    files.filter((file) => RUNNER_OBSERVABILITY_SUPPORT_PATHS.includes(file.relativePath)),
  );
  if (runnerHash !== RUNNER_OBSERVABILITY_BUNDLE_HASH)
    throw new Error(
      'RUNNER_OBSERVABILITY_BUNDLE_MISMATCH: the bundle does not carry the runner support this gateway started with. Restart the gateway before preparing or launching a worker.',
    );
  progress.totalBytes = nodeSupportBundleBytes(files);
  progress.phase = 'resolving the support directory';
  // Run support-directory probes from a guaranteed-present cwd ('/') rather than
  // vars.remoteRepo: if the slot checkout is absent, spawning in vars.remoteRepo
  // fails with a misleading `spawn /bin/zsh ENOENT`.
  const supportExecOpts = (opts?: ExecOnSlotOptions): ExecOnSlotOptions => ({
    ...opts,
    cwd: '/',
  });
  // Resolve on the execution node: quoting a literal ~/ path in a hook
  // suppresses shell expansion, and the gateway's home belongs to another host.
  const resolved = await io.exec(
    vars,
    `printf '%s\\n' ${shellExpressionForRemotePath(nodeSupportDir(vars, manifest.hash))}`,
    supportExecOpts(),
  );
  const supportDir = resolved.stdout.trim();
  if (resolved.exitCode !== 0 || !path.posix.isAbsolute(supportDir)) {
    throw new Error(
      `Node support path did not resolve to an absolute directory (exit ${resolved.exitCode}): ${resolved.stderr}`,
    );
  }
  const manifestPath = path.posix.join(supportDir, 'manifest.json');

  // The retention inventory and full checksum script grow with the farm. Send
  // large commands as files, rather than exceeding the shell's argv limit.
  const execSupport = async (command: string, opts?: ExecOnSlotOptions) => {
    if (Buffer.byteLength(command) < 32_768) return io.exec(vars, command, supportExecOpts(opts));
    const prefix = path.posix.join(path.posix.dirname(supportDir), '.command.');
    const staged = await io.exec(
      vars,
      `mktemp ${shellExpressionForRemotePath(`${prefix}XXXXXX`)}`,
      supportExecOpts(),
    );
    const scriptPath = staged.stdout.trim();
    if (staged.exitCode !== 0 || !scriptPath.startsWith(prefix))
      throw new Error(`Node support command staging failed: ${staged.stderr}`);
    let execution: PromiseSettledResult<ExecResult>;
    try {
      await io.writeFile(vars, scriptPath, command);
      execution = {
        status: 'fulfilled',
        value: await io.exec(
          vars,
          `/bin/sh ${shellExpressionForRemotePath(scriptPath)}`,
          supportExecOpts(opts),
        ),
      };
    } catch (reason) {
      execution = { status: 'rejected', reason };
    }
    try {
      const cleaned = await io.exec(
        vars,
        `rm -f ${shellExpressionForRemotePath(scriptPath)}`,
        supportExecOpts({ timeout: 10_000 }),
      );
      if (cleaned.exitCode !== 0)
        throw new Error(`Node support command cleanup failed: ${cleaned.stderr}`);
    } catch (cleanupError) {
      if (execution.status === 'rejected')
        throw new AggregateError(
          [execution.reason, cleanupError],
          'Node support execution and cleanup failed',
        );
      throw cleanupError;
    }
    if (execution.status === 'rejected') throw execution.reason;
    return execution.value;
  };

  // Always rewritten: another gateway or a prepare may have repointed the slot
  // since this process last looked, and the write is one small file.
  const activateOnNode = async (how: 'published' | 'current', publishCommand?: string) => {
    progress.phase = publishCommand ? 'publishing' : 'activating';
    const selection = nodeSupportHashPath(vars.remoteRepo, runtimeDir);
    const readOnly = options.selectSlot === false;
    let references: NodeSupportRetentionReferences | null = { selectionPaths: [], runHashes: [] };
    if (!readOnly) {
      try {
        references = await (io.retentionReferences ?? nodeSupportRetentionReferences)(vars);
      } catch {
        // Unknown ownership protects every bundle; garbage collection must not block a launch.
        references = null;
        step('support', 'Node support pruning skipped: retention inventory is unreadable');
      }
    }
    const result = await execSupport(
      buildNodeSupportActivationCommand({
        supportDir,
        supportHash: manifest.hash,
        selectionPath: readOnly ? undefined : selection,
        readerTtlMs: readOnly ? NODE_SUPPORT_READER_RETAIN_MS : undefined,
        references,
        publishCommand,
        verifyCommand:
          publishCommand || verifyMode === 'full'
            ? buildNodeSupportVerifyCommand({ supportDir, manifestPath, files })
            : presenceCommand(supportDir, manifestPath),
      }),
      { timeout: 180_000 },
    );
    // Another activation may have pruned a bundle checked before taking its lock.
    // Re-materialize it rather than selecting a directory that no longer exists.
    if (result.exitCode === 75) return false;
    if (result.exitCode !== 0) throw new Error(`Node support activation failed: ${result.stderr}`);
    console.log(
      `[node-support] ${vars.slotId} ${readOnly ? 'verified read-only' : 'now on'} bundle ${manifest.hash.slice(0, 8)} (${how}, ${files.length} files)`,
    );
    return true;
  };
  // A selecting activation is reported from its start: the node selects and may
  // prune the slot's earlier bundle before the gateway hears back, and a failed
  // activation may still have moved the slot.
  const activateBundle = async (how: 'published' | 'current', publishCommand?: string) => {
    if (options.selectSlot === false) return activateOnNode(how, publishCommand);
    notifyNodeSupportSelectionStarted(vars.slotId);
    let selected: string | null = null;
    try {
      if (await activateOnNode(how, publishCommand)) selected = supportDir;
      return selected !== null;
    } finally {
      notifyNodeSupportSelectionEnded(vars.slotId, selected);
    }
  };
  const verifyChecksums = async (dir: string, manifestFile: string): Promise<boolean> => {
    const result = await execSupport(
      buildNodeSupportVerifyCommand({ manifestPath: manifestFile, supportDir: dir, files }),
    );
    return result.exitCode === 0;
  };
  const presenceCommand = (dir: string, manifestFile: string): string => {
    const required = [
      manifestFile,
      ...RUNNER_OBSERVABILITY_SUPPORT_PATHS.map((relativePath) =>
        path.posix.join(dir, relativePath),
      ),
    ];
    return required.map((file) => `[ -f ${shellExpressionForRemotePath(file)} ]`).join(' && ');
  };
  const verifyPresence = async (dir: string, manifestFile: string): Promise<boolean> => {
    const result = await io.exec(vars, presenceCommand(dir, manifestFile), supportExecOpts());
    return result.exitCode === 0;
  };
  const verifyCurrent = (dir: string, manifestFile: string) =>
    verifyMode === 'full' ? verifyChecksums(dir, manifestFile) : verifyPresence(dir, manifestFile);

  progress.phase = 'checking the node copy';
  if (await io.fileExists(vars, manifestPath)) {
    const current = JSON.parse(await io.readFile(vars, manifestPath)) as { hash?: string };
    if (current.hash === manifest.hash) {
      // Nothing left to send: the node already holds these bytes.
      progress.sentBytes = progress.totalBytes;
      progress.phase = 'verifying the current bundle';
      if (!(await verifyCurrent(supportDir, manifestPath))) {
        throw new Error(`Node support bundle corrupt for ${manifest.hash}`);
      }
      if (await activateBundle('current')) {
        step('support', `Node support bundle current (${files.length} files)`);
        return { supportDir, hash: manifest.hash, published: false, paths: supportPaths };
      }
    }
  }

  const incomingResult = await io.exec(
    vars,
    [
      `mkdir -p ${shellExpressionForRemotePath(`${farmPathsForSlot(vars).code.support}/.incoming`)}`,
      `mktemp -d ${shellExpressionForRemotePath(
        path.posix.join(
          farmPathsForSlot(vars).code.support,
          '.incoming',
          `${manifest.hash}.XXXXXX`,
        ),
      )}`,
    ].join(' && '),
    supportExecOpts(),
  );
  if (incomingResult.exitCode !== 0) {
    throw new Error(`Node support temp dir creation failed: ${incomingResult.stderr}`);
  }
  const incomingDir = incomingResult.stdout.trim().split(/\r?\n/).at(-1);
  if (!incomingDir) throw new Error('Node support temp dir creation produced no path');
  const discardIncoming = () =>
    io.exec(vars, `rm -rf ${shellExpressionForRemotePath(incomingDir)}`, supportExecOpts());

  try {
    progress.phase = 'uploading';
    progress.sentBytes = 0;
    const chunkBytes = options.uploadChunkBytes ?? NODE_SUPPORT_UPLOAD_CHUNK_BYTES;
    for (let start = 0; start < files.length; ) {
      // At least one file per request, so a file larger than a chunk still goes.
      let end = start + 1;
      let bytes = nodeSupportBundleBytes([files[start]]);
      while (end < files.length) {
        const next = nodeSupportBundleBytes([files[end]]);
        if (bytes + next > chunkBytes) break;
        bytes += next;
        end += 1;
      }
      await io.writeFiles(
        vars,
        incomingDir,
        files.slice(start, end).map((file) => ({
          path: file.relativePath,
          content: file.contentBase64,
          mode: file.mode,
        })),
      );
      progress.sentBytes += bytes;
      start = end;
    }
    await io.writeFile(
      vars,
      path.posix.join(incomingDir, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
  } catch (error) {
    await discardIncoming();
    throw error;
  }
  progress.phase = 'verifying the upload';
  if (!(await verifyChecksums(incomingDir, path.posix.join(incomingDir, 'manifest.json')))) {
    await discardIncoming();
    throw new Error(`Node support incoming verification failed for ${manifest.hash}`);
  }
  const publishCommand = buildNodeSupportPublishCommand({
    supportRoot: farmPathsForSlot(vars).code.support,
    incomingDir,
    manifestPath,
    supportDir,
    supportHash: manifest.hash,
  });
  const publishResult = {
    exitCode: (await activateBundle('published', publishCommand)) ? 0 : 75,
    stderr: '',
  };
  if (publishResult.exitCode !== 0) {
    const cleanupResult = await discardIncoming();
    const cleanupDetail =
      cleanupResult.exitCode === 0 ? '' : `; cleanup failed: ${cleanupResult.stderr}`;
    throw new Error(`Node support publish failed: ${publishResult.stderr}${cleanupDetail}`);
  }
  const published = JSON.parse(await io.readFile(vars, manifestPath)) as { hash?: string };
  if (published.hash !== manifest.hash) {
    throw new Error(`Node support publish hash mismatch for ${manifest.hash}`);
  }
  progress.phase = 'verifying the published bundle';
  if (!(await verifyChecksums(supportDir, manifestPath))) {
    throw new Error(`Node support publish verification failed for ${manifest.hash}`);
  }
  step('support', `Synced node support bundle (${files.length} files: ${supportPaths.join(', ')})`);
  return { supportDir, hash: manifest.hash, published: true, paths: supportPaths };
}

/**
 * The bundle directory the slot currently selects, read without publishing or
 * repointing: what a prepare rendered into `{{node_support_dir}}` fixtures.
 * Undefined when a remote slot has no valid selection yet.
 */
export async function selectedNodeSupportDir(
  vars: SlotVars,
  runtimeDir: string,
  projectVars?: ProjectVars,
  io: Pick<NodeSupportIo, 'exec'> = defaultIo,
  timeout?: number,
): Promise<string | undefined> {
  if (isLocal(vars.host, vars.machine) && !usesNodeLink(vars.machine)) return farmslotRoot();
  if (currentProjectSources() ?? projectVars?.sourceContext) return farmslotDirForSlot(vars);
  const result = await io.exec(
    vars,
    nodeSupportSelectionCommand(vars.remoteRepo, runtimeDir, farmPathsForSlot(vars).code.support),
    { cwd: '/', ...(timeout ? { timeout } : {}) },
  );
  const directory = result.stdout.trim();
  return result.exitCode === 0 && path.posix.isAbsolute(directory) ? directory : undefined;
}

/**
 * Extra fixture vars a drift check renders with, matching fixture sync. An
 * unreadable selection leaves the placeholder to the renderer's default.
 */
export async function fixtureCheckVars(
  vars: SlotVars,
  projectVars: ProjectVars,
  timeout?: number,
  io: Pick<NodeSupportIo, 'exec'> = defaultIo,
): Promise<Record<string, string> | undefined> {
  try {
    const dir = await selectedNodeSupportDir(
      vars,
      projectVars.runtimeDir || '.agent',
      projectVars,
      io,
      timeout,
    );
    return dir ? { node_support_dir: dir } : undefined;
  } catch {
    return undefined;
  }
}
