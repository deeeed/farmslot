// One context per invocation: the adapter, target and slot a command acts on,
// and where each came from. The adapter resolves in this order: an explicit
// flag, the checkout's binding (the runtime context a run's prepare wrote), the
// slot whose checkout this is (slot-config), a unique detect match among the
// built-ins and the plugins the operator's libraries declare, then the host's
// default. Plugins are matched by their declaration's `detect`, never imported
// to detect; the host loads only the winner. Approvals (--approve-plan, mainnet
// and funding flags) are never part of the context: they stay explicit.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { ProjectRuntime } from '@farmslot/adapter-sdk';
import { portableRepoIdentity } from '@farmslot/agent-runtime';
import {
  DEFAULT_TASK_DIR,
  type ExecutionTemplateSourceRoot,
  libraryAppliesToDomain,
  type ProjectConfig,
  type ProjectRecipeViewerConfig,
  type SourceEntryRef,
  validateProjectRecipeConfig,
} from '@farmslot/protocol';
import {
  findSlotByRepo,
  resolveSlotPoolDir,
  SlotByRepoError,
  type SlotPoolEntry,
} from '@farmslot/protocol/node/slot-by-repo';
import { resolveRecipeLibrarySources } from '@farmslot/recipe-runner';

import {
  type AdapterLibraryOptions,
  adapterPlugin,
  declaredAdapters,
  libraryName,
} from './adapter-plugins.js';
import {
  adapterForPlatform,
  adapterPortEnv,
  checkoutRemote,
  type DeclaredDetect,
  detectAdapterMatch,
  harnessAdapters,
  isPlatformTarget,
} from './adapters.js';
import { type ContractedCommand, optionValues } from './command-contract.js';
import {
  type ContextPortName,
  type ContextSource,
  type HarnessContext,
  ProjectBindingError,
  type ResolvedProjectBinding,
  type ResolvedProjectLibrary,
} from './context-state.js';
import { inputSourceSnapshot, providerSourceSnapshot } from './execution-provenance.js';
import { gitTopLevel } from './git-read.js';
import {
  configureHarnessHost,
  type HarnessHostConfig,
  validateRelativeRecipePath,
} from './host.js';
import { gitLibraryProvenance } from './library-provenance.js';
import { type CliOptions, optionString, type ParsedArgs } from './parse-args.js';
import {
  DEFAULT_RECIPE_RUNTIME_DIR,
  isPathWithin as within,
  recipeOutputRoots,
  recipeRuntimeDir,
} from './paths.js';
import { parseProjectInvocation, type ProjectCommandInvocation } from './project-command.js';
import { providerEnvironmentRoot, resolveProviderModule } from './provider-root.js';
import type { RecipeEngine } from './run-engine.js';

export interface ResolveHarnessContextOptions {
  /** The command's tokens, after the command name. */
  tokens: readonly string[];
  /**
   * The command's positionals as its grammar reads them (`contractPositionals`);
   * the first may be a platform target (`launch --json ios`). Default: the
   * first token, when it is not an option.
   */
  positionals?: readonly string[];
  /** false: resolve the target and slot only, never an adapter. Default true. */
  adapter?: boolean;
  /** Default: process.cwd(). */
  cwd?: string;
  /** The libraries whose declarations are candidates: the loader's trust set. */
  load?: AdapterLibraryOptions;
  /** The adapter a runtime context's or slot's `platform` names, when it is not an adapter id. */
  slotAdapter?(platform: string): string | undefined;
  /**
   * The pool directory slot-config reads. Default (`resolveSlotPoolDir`):
   * FARMSLOT_POOL_DIR, else $FARMSLOT_ROOT/pool, else ~/farmslot-node/pool when
   * it exists. Without one, a checkout whose runtime context names no slot
   * reports `slot: { value: null, source: 'none', detail: 'no-pool-dir' }`.
   */
  slotPoolDir?: string;
  /** false for help/completion, which never execute on the selected slot. */
  strictSlot?: boolean;
  /** Pool selector by default; legacy provision commands use --slot as a new identity. */
  slotSelection?: 'pool' | 'identity';
  /** The adapter when nothing else decides. */
  defaultAdapter?: string;
  /** App runtime target; pool lookup remains rooted at the checkout. */
  runtimeTarget?: string;
}

type ContextAdapter = NonNullable<HarnessContext['adapter']>;
type ContextSlot = Extract<NonNullable<HarnessContext['slot']>, { value: string }>;

/**
 * Resolve the invocation's context. Throws AdapterAmbiguousError when detection
 * is reached and more than one adapter matches the target.
 */
export async function resolveHarnessContext(
  options: ResolveHarnessContextOptions,
): Promise<HarnessContext> {
  const cwd = options.cwd ?? process.cwd();
  const targetFlag = optionValues(options.tokens, '--target').at(-1);
  const target: HarnessContext['target'] = targetFlag
    ? { value: path.resolve(cwd, targetFlag), source: 'flag', detail: '--target' }
    : { value: path.resolve(cwd), source: 'default', detail: 'cwd' };

  const registry = harnessAdapters();
  const declared = await declaredAdapters(options.load);
  const known = (id: string | undefined): string | undefined =>
    id !== undefined && (registry.has(id) || declared.some((entry) => entry.id === id))
      ? id
      : undefined;
  const platformAdapter = (platform: unknown): string | undefined =>
    typeof platform === 'string' && platform
      ? known(options.slotAdapter?.(platform) ?? adapterForPlatform(platform))
      : undefined;

  // Without --target, a subdirectory answers for its checkout: the binding, the
  // slot and detection read the Git top level.
  const root = targetFlag ? target.value : (gitTopLevel(target.value) ?? target.value);
  const runtimeDir = optionValues(options.tokens, '--runtime-dir').at(-1);
  const binding = readBinding(options.runtimeTarget ?? root, runtimeDir);
  const runtime = binding.runtime;
  const pool = options.slotPoolDir
    ? { dir: options.slotPoolDir, source: 'option' as const }
    : resolveSlotPoolDir();
  const requestedSlot =
    options.slotSelection === 'identity'
      ? undefined
      : optionValues(options.tokens, '--slot').at(-1);
  const pooled = pool
    ? await poolSlot(
        root,
        pool.dir,
        pool.source === 'farmslot-node' ? 'slot-config (~/farmslot-node/pool)' : 'slot-config',
        requestedSlot,
        options.strictSlot ?? true,
        options.slotSelection,
      )
    : 'no-pool-dir';
  const pooledSlot = typeof pooled === 'object' ? pooled : undefined;
  if (requestedSlot && options.strictSlot !== false && !pooledSlot)
    throw new SlotByRepoError([], requestedSlot);
  // The pool's slot keeps the owned runtime context's ports beside its own
  // (camelCase runtime keys, snake_case pool keys), so they can win the fill.
  const owned = runtimeSlot(runtime);
  const slot: HarnessContext['slot'] =
    (pooledSlot
      ? owned &&
        owned.value !== pooledSlot.slot.value &&
        runtimeDir !== undefined &&
        path.normalize(runtimeDir) !== DEFAULT_RECIPE_RUNTIME_DIR
        ? // An explicit --runtime-dir scratch runtime names its own slot:
          // identity and ports describe that runtime, the pool's ports filling
          // only what it lacks. The default context keeps the pool's identity.
          {
            ...owned,
            poolFile: pooledSlot.slot.poolFile,
            poolSlot: pooledSlot.slot.value,
            ports: { ...pooledSlot.slot.ports, ...owned.ports },
          }
        : {
            ...pooledSlot.slot,
            ports: { ...pooledSlot.slot.ports, ...runtimePorts(runtime) },
          }
      : undefined) ??
    owned ??
    (pool === undefined || pooled === 'no-pool-dir'
      ? { value: null, source: 'none', detail: 'no-pool-dir' }
      : { value: null, source: 'none', detail: 'not-in-pool', poolDir: pool.dir });

  const adapter: ContextAdapter | undefined =
    options.adapter === false
      ? undefined
      : (flagAdapter(options.tokens, options.positionals) ??
        sourced(platformAdapter(runtime?.platform), 'binding', 'runtime-context') ??
        sourced(platformAdapter(pooledSlot?.platform), 'slot', 'slot-config') ??
        detectedAdapter(
          root,
          // A declaration that claims a built-in id is no candidate; selecting
          // it reports the conflict.
          declared.filter((entry) => !registry.has(entry.id) || adapterPlugin(entry.id)),
        ) ??
        sourced(options.defaultAdapter, 'default', 'default'));

  return {
    ...(adapter ? { adapter } : {}),
    target,
    ...(slot ? { slot } : {}),
    ...(binding.ignored ? { ignoredBinding: binding.ignored } : {}),
    ...(binding.path ? { runtimeConfigPath: binding.path } : {}),
  };
}

// Each generic port option, and the slot ports that fill it, in order.
// Per port: the option and its aliases (a typed one is the adapter's to read),
// the environment names the adapters read (`read`: any one set means the user
// chose; the fill never replaces it), and the names the fill sets, which are
// the ones recipe-cli itself sets for a typed flag. The slot's ports: the owned
// runtime context's first (a --runtime-dir scratch runtime names its own),
// then the pool's.
const PORT_OPTIONS: readonly {
  name: ContextPortName;
  option: string;
  aliases: readonly string[];
  read: readonly string[];
  set: readonly string[];
  slot: readonly string[];
}[] = [
  {
    name: 'cdp',
    option: '--cdp-port',
    aliases: [],
    read: ['RECIPE_CDP_PORT', 'CDP_PORT'],
    set: ['RECIPE_CDP_PORT', 'CDP_PORT'],
    slot: ['cdpPort', 'cdp_port'],
  },
  {
    name: 'watcher',
    option: '--watcher-port',
    // `doctor`/`stop --port` and the retired `--metro-port` name the same port.
    aliases: ['--port', '--metro-port'],
    read: ['TERMINAL_APP_PORT', 'RECIPE_WATCHER_PORT', 'WATCHER_PORT', 'METRO_PORT'],
    set: ['RECIPE_WATCHER_PORT', 'WATCHER_PORT', 'METRO_PORT'],
    slot: ['devServerPort', 'watcherPort', 'metroPort', 'port'],
  },
];

/**
 * The generic ports `options` (a command's grammar) takes, and the
 * environment that fills the ones the user left open. The command's argv is
 * never touched: a slot port reaches the adapter through the environment it
 * already reads, which every adapter ranks below a typed flag, an alias and a
 * passthrough port. A port is filled only when no spelling of it was typed and
 * none of its environment names holds a port; a registered adapter's own port
 * names (`devServer.portEnv`) are read and set with the watcher port's.
 */
export function contextPorts(
  context: HarnessContext,
  tokens: readonly string[],
  options: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv = process.env,
): { ports?: NonNullable<HarnessContext['ports']>; env: Record<string, string> } {
  const ports: NonNullable<HarnessContext['ports']> = {};
  const fill: Record<string, string> = {};
  const slotPorts = context.slot?.value ? context.slot.ports : {};
  for (const { name, option, aliases, read, set, slot } of PORT_OPTIONS) {
    if (!(option in options)) continue;
    const extra = name === 'watcher' ? adapterPortEnv() : [];
    const typed = [
      ...[option, ...aliases]
        .filter((spelling) => spelling in options)
        .flatMap((spelling) => optionValues(tokens, spelling)),
      // A leaf's own port after `--` holds too: no fill competes with it.
      ...passthroughValues(tokens, [option, ...aliases]),
    ];
    if (typed.length > 0) {
      // The handler picks among the spellings; report the value only when they agree.
      const values = new Set(typed.map(Number));
      const [value] = [...values];
      ports[name] =
        values.size === 1 && Number.isInteger(value) && value! > 0
          ? { value: value!, source: 'flag' }
          : { source: 'flag' };
      continue;
    }
    let invalidEnv: { name: string; value: string } | undefined;
    const held = [...read, ...extra].find((key) => {
      const raw = env[key];
      if (raw === undefined || raw === '') return false;
      const port = Number(raw);
      if (Number.isInteger(port) && port > 0) return true;
      // Not a port: it holds nothing, and the report shows what was there.
      invalidEnv ??= { name: key, value: raw };
      return false;
    });
    if (held !== undefined) {
      ports[name] = { value: Number(env[held]), source: 'env', filled: false };
      continue;
    }
    const fromSlot = slot.map((key) => slotPorts[key]).find((port) => port !== undefined);
    if (fromSlot === undefined) continue;
    const names = [...new Set([...set, ...extra])];
    for (const key of names) fill[key] = String(fromSlot);
    ports[name] = {
      value: fromSlot,
      source: 'slot',
      filled: true,
      via: 'env',
      names,
      ...(invalidEnv ? { invalidEnv } : {}),
    };
  }
  return { ...(Object.keys(ports).length > 0 ? { ports } : {}), env: fill };
}

// The values `spellings` take after `--` (separate or `=value`), where the
// command's grammar does not apply and a leaf reads its own arguments.
function passthroughValues(tokens: readonly string[], spellings: readonly string[]): string[] {
  const divider = tokens.indexOf('--');
  if (divider === -1) return [];
  const values: string[] = [];
  const rest = tokens.slice(divider + 1);
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index] ?? '';
    for (const spelling of spellings) {
      if (token === spelling) values.push(rest[index + 1] ?? '');
      else if (token.startsWith(`${spelling}=`)) values.push(token.slice(spelling.length + 1));
    }
  }
  return values;
}

/** The one human line: `context: adapter <id> (<source>), target <path> (<source>), slot <id> (<source>)`. */
export function formatHarnessContext(context: HarnessContext): string {
  const adapter = context.adapter
    ? `adapter ${context.adapter.value} (${
        context.adapter.source === 'detect'
          ? `detected: ${context.adapter.detail}`
          : context.adapter.detail
      })`
    : 'adapter none';
  const parts = [adapter, `target ${context.target.value} (${context.target.detail})`];
  if (context.slot?.value === null)
    parts.push(
      context.slot.detail === 'not-in-pool'
        ? `slot unknown (not in ${homeRelative(context.slot.poolDir)})`
        : 'slot unknown (no pool dir)',
    );
  else if (context.slot) parts.push(`slot ${context.slot.value} (${context.slot.detail})`);
  const ports = Object.entries(context.ports ?? {}).map(
    ([name, port]) =>
      `${name}${port.value === undefined ? '' : ` ${port.value}`} (${
        port.source === 'env' ? 'env, not filled' : port.source
      })`,
  );
  if (ports.length > 0) parts.push(`ports ${ports.join(', ')}`);
  if (context.ignoredBinding)
    parts.push(
      `binding ignored (belongs to ${context.ignoredBinding.repoRoot ?? 'an unnamed checkout'})`,
    );
  return `context: ${parts.join(', ')}`;
}

function sourced(
  value: string | undefined,
  source: ContextAdapter['source'],
  detail: string,
): ContextAdapter | undefined {
  return value === undefined ? undefined : { value, source, detail };
}

// The last --adapter, else the adapter of the last --platform, else a first
// positional that is a platform target (`launch ios`, `launch --json ios`).
function flagAdapter(
  tokens: readonly string[],
  positionals: readonly string[] | undefined,
): ContextAdapter | undefined {
  const adapter = optionValues(tokens, '--adapter').at(-1);
  if (adapter !== undefined) return { value: adapter, source: 'flag', detail: '--adapter' };
  const platform = optionValues(tokens, '--platform').at(-1);
  if (platform !== undefined)
    return {
      value: adapterForPlatform(platform) ?? platform,
      source: 'flag',
      detail: '--platform',
    };
  const first = positionals ? positionals[0] : tokens[0];
  if (first !== undefined && !first.startsWith('-') && isPlatformTarget(first))
    return { value: adapterForPlatform(first) ?? first, source: 'flag', detail: 'positional' };
  return undefined;
}

// Built-ins by their `detect`, plugins by their declaration's: a plugin is
// never imported to detect it.
function detectedAdapter(
  target: string,
  declared: readonly DeclaredDetect[],
): ContextAdapter | undefined {
  const winner = detectAdapterMatch(target, declared);
  return winner
    ? {
        value: winner.adapter,
        source: 'detect',
        detail: winner.matched.join('+'),
        matched: winner.matched,
        ...(winner.library ? { library: winner.library } : {}),
      }
    : undefined;
}

type RuntimeContext = Record<string, unknown>;

// The runtime context a run's prepare wrote for this checkout, read where the
// commands read it: RECIPE_RUNTIME_CONTEXT, else <root>/<runtime dir>, where an
// explicit --runtime-dir counts before RECIPE_RUNTIME_DIR. A context whose
// repoRoot is another checkout (an inherited RECIPE_RUNTIME_CONTEXT) binds
// nothing and is reported; one without repoRoot binds only from inside `root`.
function readBinding(
  root: string,
  runtimeDir: string | undefined,
): {
  runtime?: RuntimeContext;
  path?: string;
  ignored?: NonNullable<HarnessContext['ignoredBinding']>;
} {
  let file: string;
  let value: unknown;
  try {
    file =
      process.env.RECIPE_RUNTIME_CONTEXT ??
      path.join(
        root,
        runtimeDir === undefined
          ? recipeRuntimeDir()
          : validateRelativeRecipePath('--runtime-dir', runtimeDir),
        'agentic-runtime.json',
      );
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // No context, one mid-write, an unreadable one, or a runtime dir the
    // command will refuse itself: the checkout is unbound.
    return {};
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const runtime = value as RuntimeContext;
  const repoRoot = typeof runtime.repoRoot === 'string' ? runtime.repoRoot : undefined;
  return runtimeContextOwned(root, file, runtime)
    ? { runtime, path: file }
    : { ignored: { path: file, repoRoot: repoRoot ?? null } };
}

/**
 * Whether the runtime context read from `file` belongs to the checkout `root`:
 * its `repoRoot` is the selected target or its Git top level (real paths), or, without
 * `repoRoot`, the file sits inside `root`. Anything else is another
 * checkout's (an inherited RECIPE_RUNTIME_CONTEXT) and describes nothing here.
 */
export function runtimeContextOwned(
  root: string,
  file: string,
  context: Readonly<Record<string, unknown>>,
): boolean {
  // The checkout itself, not one nested in it: a clone under <checkout>/temp
  // has its own top level and inherits nothing.
  return typeof context.repoRoot === 'string'
    ? samePath(context.repoRoot, root) || samePath(context.repoRoot, gitTopLevel(root) ?? root)
    : within(root, file);
}

function samePath(left: string, right: string): boolean {
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    // A path that does not exist is nobody's checkout.
    return false;
  }
}

// `dir` with the home directory spelled `~`, for the human line.
function homeRelative(dir: string): string {
  const home = os.homedir();
  return dir === home || dir.startsWith(`${home}${path.sep}`) ? `~${dir.slice(home.length)}` : dir;
}

const RUNTIME_PORTS = ['watcherPort', 'devServerPort', 'metroPort', 'cdpPort'] as const;

function runtimeSlot(runtime: RuntimeContext | undefined): ContextSlot | undefined {
  if (typeof runtime?.slotId !== 'string' || !runtime.slotId) return undefined;
  return {
    value: runtime.slotId,
    source: 'binding',
    detail: 'runtime-context',
    ports: runtimePorts(runtime),
  };
}

function runtimePorts(runtime: RuntimeContext | undefined): Record<string, number> {
  const ports: Record<string, number> = {};
  for (const field of RUNTIME_PORTS) {
    const port = Number(runtime?.[field]);
    if (runtime?.[field] !== undefined && Number.isInteger(port) && port > 0) ports[field] = port;
  }
  return ports;
}

// The slot slot-config maps this checkout to, with its own platform (never the
// pool's) for the adapter step; 'no-pool-dir' when the directory does not read.
async function poolSlot(
  target: string,
  poolDir: string,
  detail: ContextSlot['detail'],
  slotId?: string,
  strict = true,
  selection?: ResolveHarnessContextOptions['slotSelection'],
): Promise<{ slot: ContextSlot; platform?: string } | 'no-pool-dir' | undefined> {
  let real: string;
  try {
    real = fs.realpathSync(target);
  } catch (error) {
    // A missing checkout has no slot; any other IO failure is real.
    if (missing(error)) return undefined;
    throw error;
  }
  let match;
  try {
    match = await findSlotByRepo(poolDir, real, { strict, ...(slotId ? { slotId } : {}) });
  } catch (error) {
    if (error instanceof SlotByRepoError && selection === 'identity')
      throw Object.assign(error, {
        userAction: 'map this checkout to a single pool slot; use --target for a separate checkout',
      });
    // A pool directory that does not exist is none; one that does not read
    // (EACCES and the like) is a real failure.
    if (missing(error)) return 'no-pool-dir';
    throw error;
  }
  if (!match) return undefined;
  const ports: Record<string, number> = {};
  for (const resource of Object.values(match.slot.resources ?? {})) {
    for (const [field, value] of Object.entries(resource)) {
      const port = Number(value);
      if (/port$/u.test(field) && Number.isInteger(port) && port > 0) ports[field] = port;
    }
  }
  return {
    slot: {
      value: match.slot.id,
      source: 'slot',
      detail,
      ...(match.slot.session ? { session: match.slot.session } : {}),
      poolFile: match.poolFile,
      ports,
    },
    ...(match.slot.platform ? { platform: match.slot.platform } : {}),
  };
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Registered pack metadata. `root` is the directory containing project.json. */
export interface ConfiguredRecipeProject {
  config: Pick<ProjectConfig, 'name' | 'repoUrl' | 'paths' | 'apps' | 'recipe'>;
  root: string;
}

export interface ResolveProjectContextOptions extends ResolveHarnessContextOptions {
  authorizedProviders?: LoadProjectProviderOptions['authorizedProviders'];
  command?: LoadProjectProviderOptions['command'];
  options?: LoadProjectProviderOptions['options'];
  /** Active run/command domain used to scope domain-restricted `recipe.libraries[]`. */
  domain?: string;
  /** Supplied by the farm's shared, attested binding resolver. Harnesses never resolve refs. */
  resolveSourceBinding?: (selection: SourceEntryRef) => {
    root: string;
    commit: string;
    lockDigest: string;
  };
  projects?: readonly ConfiguredRecipeProject[];
  /** Explicit operator-owned project registry, with <name>/project.json entries. */
  projectsDir?: string;
  defaultProject?: string;
}

export interface ProjectProvider {
  runtime: ProjectRuntime;
  engine?: RecipeEngine;
  /** Project presentation and owned companions consumed by the shared lifecycle handlers. */
  commandOptions?: {
    task?: import('./commands/task-init.js').ProjectTaskCommandOptions;
    recipeQuality?: import('./commands/recipe-quality.js').RecipeQualityCommandOptions;
    review?: import('./commands/review.js').ReviewCommandOptions;
    doctor?: Partial<import('./commands/doctor.js').DoctorCommandOptions>;
    status?: import('./commands/status.js').StatusCommandOptions;
    stop?: import('./commands/stop.js').StopCommandOptions;
    logs?: import('./commands/logs.js').LogsCommandOptions;
  };
  cancel?(): void | Promise<void>;
  finalize?(): void | Promise<void>;
}

export interface LoadProjectProviderOptions {
  /** Exact module paths or declared refs authorized by this invocation's operator. */
  authorizedProviders?: readonly string[];
  host?: HarnessHostConfig;
  hostHints?: Pick<
    HarnessHostConfig,
    | 'doctorHint'
    | 'doctorCommand'
    | 'supportsLast'
    | 'journaledCommands'
    | 'taskRunCliArgs'
    | 'viewCommand'
    | 'closeoutCommand'
  >;
  command?: string;
  options?: CliOptions;
  /** Target and paths already resolved by the shared host, authoritative over raw input. */
  resolvedOptions?: CliOptions;
  invocation?: ProjectCommandInvocation;
  onParsedInvocation?(invocation: ParsedArgs): void;
}

// Authority and the checked source identity cannot be supplied by discovered JSON
// or changed by a caller editing the report data between resolution and loading.
const projectProviders = new WeakMap<HarnessContext, ResolvedProjectBinding['provider']>();
const projectLibraries = new WeakMap<HarnessContext, ResolvedProjectLibrary[]>();
const providerOutputRoots = new WeakMap<HarnessContext, string[]>();
const providerAttestedCommits = new WeakMap<HarnessContext, string>();
const importedProviderSources = new Map<string, string>();

type ProjectContextPoolSlot = Pick<SlotPoolEntry, 'id' | 'platform'> & {
  project?: string;
  app?: string;
  domain?: string;
};
interface ProjectContextPool {
  project?: string;
  domain?: string;
  env?: Record<string, string>;
  slots?: ProjectContextPoolSlot[];
}

/** Pool metadata for project and provider selection after the slot lookup. */
export function readProjectPool(context: HarnessContext): ProjectContextPool | undefined {
  return context.slot?.value && context.slot.poolFile
    ? (JSON.parse(fs.readFileSync(context.slot.poolFile, 'utf8')) as ProjectContextPool)
    : undefined;
}

/** Registered projects, then the checkout's own project.json when no registered one shares its name. */
function projectEntries(
  options: Pick<ResolveProjectContextOptions, 'projects' | 'projectsDir'>,
  checkoutRoot: string,
): { registered: ConfiguredRecipeProject[]; entries: ConfiguredRecipeProject[] } {
  const registered = [...(options.projects ?? [])];
  if (options.projectsDir) {
    for (const name of fs.readdirSync(options.projectsDir).sort()) {
      const root = path.join(options.projectsDir, name);
      const file = path.join(root, 'project.json');
      if (fs.existsSync(file)) registered.push({ root, config: readProject(file) });
    }
  }
  const localFile = path.join(checkoutRoot, 'project.json');
  const discovered = fs.existsSync(localFile)
    ? [{ root: checkoutRoot, config: readProject(localFile) }]
    : [];
  return {
    registered,
    entries: [
      ...registered,
      ...discovered.filter(
        (entry) => !registered.some((existing) => existing.config.name === entry.config.name),
      ),
    ],
  };
}

/**
 * The project a command selects: `--project`, then the checkout's runtime binding, its slot,
 * then detection by checkout path or origin, then the default. Reads metadata only.
 */
async function selectProject(options: ResolveProjectContextOptions, metadataOnly = false) {
  const cwd = options.cwd ?? process.cwd();
  const requested = optionValues(options.tokens, '--target').at(-1);
  const checkoutRoot =
    gitTopLevel(path.resolve(cwd, requested ?? '.')) ?? path.resolve(cwd, requested ?? '.');
  if (!fs.existsSync(checkoutRoot)) {
    throw new ProjectBindingError(
      'TARGET_INCOMPATIBLE',
      `Checkout ${checkoutRoot} does not exist.`,
      'select an existing checkout with --target',
    );
  }
  const divider = options.tokens.indexOf('--');
  const optionEnd = divider < 0 ? options.tokens.length : divider;
  const contextOptions = {
    ...options,
    tokens: [
      ...options.tokens.slice(0, optionEnd),
      '--target',
      checkoutRoot,
      ...options.tokens.slice(optionEnd),
    ],
    adapter: false,
  };
  const runtime = readBinding(
    checkoutRoot,
    optionValues(options.tokens, '--runtime-dir').at(-1),
  ).runtime;
  const projectFlag = optionValues(options.tokens, '--project').at(-1);
  const bindingName = stringField(runtime, 'project');
  // Reading metadata needs no execution slot: an explicit or bound project already decides,
  // so slots sharing this checkout need no disambiguation.
  const context = await resolveHarnessContext(
    metadataOnly && (projectFlag ?? bindingName)
      ? { ...contextOptions, strictSlot: false }
      : contextOptions,
  );
  const { registered, entries } = projectEntries(options, checkoutRoot);
  const pool = readProjectPool(context);
  const poolSlot = context.slot?.value ? (context.slot.poolSlot ?? context.slot.value) : undefined;
  const slot = pool?.slots?.find((entry) => entry.id === poolSlot);
  const slotName = slot?.project ?? pool?.project;
  const named = projectFlag ?? bindingName ?? slotName;
  const remote = checkoutRemote(checkoutRoot) || undefined;
  let source: ContextSource = projectFlag
    ? 'flag'
    : bindingName
      ? 'binding'
      : slotName
        ? 'slot'
        : 'detect';
  let candidates = named
    ? entries.filter((entry) => entry.config.name === named)
    : entries.filter((entry) => {
        if (samePath(entry.root, checkoutRoot)) return true;
        return (
          remote !== undefined &&
          repositoryIdentity(remote) === repositoryIdentity(entry.config.repoUrl)
        );
      });
  if (!named && candidates.length === 0 && options.defaultProject) {
    candidates = entries.filter((entry) => entry.config.name === options.defaultProject);
    source = 'default';
  }
  if (candidates.length !== 1) {
    throw new ProjectBindingError(
      candidates.length > 1 ? 'PROJECT_AMBIGUOUS' : 'PROJECT_NOT_FOUND',
      candidates.length > 1
        ? 'More than one project matches this checkout.'
        : `No project binding found${named ? ` for ${named}` : ''}.`,
      'select a registered project with --project <name>',
      candidates.map((entry) => entry.config.name),
      source === 'default' ? options.defaultProject : named,
    );
  }
  const selected = candidates[0]!;
  return {
    cwd,
    requested,
    checkoutRoot,
    contextOptions,
    context,
    runtime,
    registered,
    pool,
    slot,
    projectFlag,
    remote,
    source,
    selected,
  };
}

/**
 * The run evidence viewer settings of the project a command selects, by the same rules as
 * execution but without its provider, app or checkout-origin prerequisites. Undefined only
 * when nothing selects a project and none matches the checkout.
 */
export async function resolveProjectViewer(
  options: ResolveProjectContextOptions,
): Promise<{ root: string; viewer?: ProjectRecipeViewerConfig } | undefined> {
  let selected: ConfiguredRecipeProject;
  try {
    ({ selected } = await selectProject(options, true));
  } catch (error) {
    // A run folder needs no project: only an unselected checkout outside every project falls
    // back to the default page; an explicit, bound or ambiguous selection that fails throws.
    if (
      error instanceof ProjectBindingError &&
      error.code === 'PROJECT_NOT_FOUND' &&
      error.selectedProject === undefined
    )
      return undefined;
    throw error;
  }
  const { root, config } = selected;
  if (config.recipe !== undefined) validateProjectRecipeConfig(config.recipe);
  return { root, ...(config.recipe?.viewer ? { viewer: config.recipe.viewer } : {}) };
}

/** Read project metadata and resolve defaults without importing executable code. */
export async function resolveProjectContext(
  options: ResolveProjectContextOptions,
): Promise<HarnessContext> {
  const selection = await selectProject(options);
  const {
    cwd,
    requested,
    checkoutRoot,
    contextOptions,
    registered,
    pool,
    slot,
    projectFlag,
    remote,
    selected,
  } = selection;
  let { context, runtime, source } = selection;
  const config = selected.config;
  const root = fs.realpathSync(selected.root);
  const recipe = config.recipe;
  if (!recipe?.provider?.module) {
    throw new ProjectBindingError(
      'PROVIDER_MISSING',
      `Project ${config.name} has no recipe provider.`,
      'configure recipe.provider in project.json',
    );
  }
  const apps = config.apps ?? (recipe.app ? [recipe.app] : []);
  const appFlag = optionValues(options.tokens, '--app').at(-1);
  const selectedApp = appFlag ?? stringField(runtime, 'app') ?? slot?.app;
  const appDirectory = requested ? path.resolve(cwd, requested) : cwd;
  const detectedApps = apps.filter((entry) => within(path.join(checkoutRoot, entry), appDirectory));
  if (!selectedApp && detectedApps.length > 1) {
    throw new ProjectBindingError(
      'APP_AMBIGUOUS',
      'More than one declared app contains this directory.',
      'select an app with --app <path>',
      detectedApps,
    );
  }
  const app =
    selectedApp ?? detectedApps[0] ?? recipe.app ?? (apps.length === 1 ? apps[0] : undefined);
  if ((app && !apps.includes(app)) || (!app && apps.length > 1)) {
    throw new ProjectBindingError(
      app ? 'APP_INCOMPATIBLE' : 'APP_AMBIGUOUS',
      app
        ? `App ${app} is not declared by project ${config.name}.`
        : `Project ${config.name} needs an app selection.`,
      'select a declared app with --app <path>',
      apps,
    );
  }
  const target = options.runtimeTarget
    ? path.resolve(cwd, options.runtimeTarget)
    : app
      ? path.join(checkoutRoot, validateRelativeRecipePath('--app', app))
      : checkoutRoot;
  if (!fs.existsSync(target) || (!options.runtimeTarget && !within(checkoutRoot, target))) {
    throw new ProjectBindingError(
      'TARGET_INCOMPATIBLE',
      `Target ${target} is outside or missing from this checkout.`,
      'select an existing checkout and app',
    );
  }
  if (target !== checkoutRoot) {
    context = await resolveHarnessContext({ ...contextOptions, runtimeTarget: target });
    runtime = readBinding(target, optionValues(options.tokens, '--runtime-dir').at(-1)).runtime;
    const targetProject = stringField(runtime, 'project');
    if (targetProject && targetProject !== config.name && !projectFlag) {
      throw new ProjectBindingError(
        'PROJECT_INCOMPATIBLE',
        `App runtime names project ${targetProject}, not ${config.name}.`,
        'select the intended project explicitly with --project',
      );
    }
  }
  if (
    remote &&
    config.repoUrl &&
    repositoryIdentity(remote) !== repositoryIdentity(config.repoUrl)
  ) {
    throw new ProjectBindingError(
      'PROJECT_INCOMPATIBLE',
      `Project ${config.name} does not match checkout origin ${remote}.`,
      'select the project registered for this checkout',
    );
  }
  const configured = registered.includes(selected);
  validateProjectRecipeConfig(recipe);
  const runtimeDir = validateRelativeRecipePath(
    'runtime directory',
    optionValues(options.tokens, '--runtime-dir').at(-1) ?? recipeRuntimeDir(),
  );
  const artifactDir = validateRelativeRecipePath(
    'artifact directory',
    (options.command === 'run' || options.command === 'call'
      ? undefined
      : optionValues(options.tokens, '--artifacts-dir').at(-1)) ?? config.paths.artifactDir,
  );
  const executionArtifacts =
    options.command === 'run' || options.command === 'call'
      ? (optionString(options.options ?? {}, 'artifactsDir') ??
        optionValues(options.tokens, '--artifacts-dir').at(-1))
      : undefined;
  const outputPaths = {
    checkoutRoot,
    runtimeDir,
    artifactDir,
    farmRuntimeDir: validateRelativeRecipePath('farm runtime directory', config.paths.runtimeDir),
    ...(executionArtifacts === undefined
      ? {}
      : {
          executionArtifactsDir: path.resolve(
            checkoutRoot,
            path.isAbsolute(executionArtifacts)
              ? executionArtifacts
              : validateRelativeRecipePath('artifact directory', executionArtifacts),
          ),
        }),
  };
  const excludedRoots = recipeOutputRoots(target, outputPaths);
  const environment = { ...pool?.env, ...(options.load?.env ?? process.env) };
  const existingSourceRoot = (value: string, label = value): string => {
    try {
      return fs.realpathSync(value);
    } catch (error) {
      if (!missing(error)) throw error;
      throw new ProjectBindingError(
        'SOURCE_ROOT_MISSING',
        `Configured source root ${label} does not exist.`,
        'configure an existing provider or library path in the selected pool or project',
      );
    }
  };
  const attestedCommits = new Map<string, string>();
  const sourceRoot = (ref: ExecutionTemplateSourceRoot, poolSelected = false): string => {
    if (ref.sourceId) {
      if (!options.resolveSourceBinding)
        throw new ProjectBindingError(
          'SOURCE_LOCK_REQUIRED',
          'Declared source has no verified materialization.',
          'execute through a source-admitted Farmslot invocation',
        );
      const binding = options.resolveSourceBinding({ sourceId: ref.sourceId, entry: ref.entry });
      const root = existingSourceRoot(binding.root);
      attestedCommits.set(root, binding.commit);
      return root;
    }
    if (options.resolveSourceBinding && ref.env)
      throw new ProjectBindingError(
        'SOURCE_UNDECLARED',
        'A locked provider or library cannot use an environment checkout.',
        'declare a sourceId and contained entry instead',
      );
    if (!configured)
      throw new ProjectBindingError(
        'SOURCE_UNAUTHORIZED',
        'Discovered root references cannot read operator environment or checkout paths.',
        'register the project before resolving provider or library root references',
      );
    const value = ref.env
      ? poolSelected
        ? (providerEnvironmentRoot(recipe.provider, {
            env: options.load?.env ?? process.env,
            poolEnv: pool?.env,
            authorizedProviders: options.authorizedProviders,
          })?.root ?? environment[ref.env])
        : environment[ref.env]
      : path.resolve(options.resolveSourceBinding ? root : checkoutRoot, ref.projectPath!);
    if (!value)
      throw new ProjectBindingError(
        'SOURCE_ROOT_MISSING',
        `Missing configured source root ${ref.env ?? ref.projectPath}.`,
        `set ${ref.env ?? 'the project path'} in the operator environment or selected pool.env`,
      );
    return existingSourceRoot(value, ref.env ?? ref.projectPath);
  };
  const providerRoot = recipe.provider.root ? sourceRoot(recipe.provider.root, true) : undefined;
  const providerCommit = providerRoot ? attestedCommits.get(providerRoot) : undefined;
  const provider = resolveProvider(
    recipe.provider,
    root,
    configured,
    providerRoot,
    excludedRoots,
    providerCommit,
  );
  const overrides = await resolveRecipeLibrarySources({
    cliEntries: optionValues(options.tokens, '--library'),
    ...(options.load?.env ? { env: options.load.env } : {}),
  });
  if (options.resolveSourceBinding && overrides.length)
    throw new ProjectBindingError(
      'SOURCE_UNDECLARED',
      'Locked execution cannot override libraries with loose checkout paths.',
      'use a pushed branch source pin',
    );
  const libraries: ResolvedProjectLibrary[] = overrides.map((entry) => {
    const libraryRoot = existingSourceRoot(path.resolve(cwd, entry.root));
    const identity = inputSourceSnapshot(libraryRoot, excludedRoots);
    const name = libraryName({ ...entry, root: libraryRoot });
    return {
      ...entry,
      root: libraryRoot,
      name,
      identity,
    };
  });
  const activeDomain =
    normalizeDomain(options.domain) ??
    normalizeDomain(optionValues(options.tokens, '--domain').at(-1)) ??
    normalizeDomain(optionString(options.options ?? {}, 'domain')) ??
    normalizeDomain(stringField(runtime, 'domain')) ??
    normalizeDomain(slot?.domain) ??
    normalizeDomain(environment.FARMSLOT_DOMAIN) ??
    normalizeDomain(environment.MM_HARNESS_DOMAIN) ??
    normalizeDomain(pool?.domain) ??
    normalizeDomain(recipe.domain);
  for (const entry of recipe.libraries ?? []) {
    if (!libraryAppliesToDomain(entry, activeDomain)) {
      const explicitOverride = libraries.find((library) => library.name === entry.name);
      const declaredDomains = entry.domains?.join(', ') ?? '';
      if (explicitOverride) {
        process.stderr.write(
          `[recipe] warning: library "${entry.name}" is scoped to domain(s) [${declaredDomains}] (active domain: ${activeDomain ?? 'none'}); skipping project entry while keeping explicit --library override.\n`,
        );
      } else {
        process.stderr.write(
          `[recipe] skipping library "${entry.name}" (scoped to domain(s) [${declaredDomains}], active domain: ${activeDomain ?? 'none'}).\n`,
        );
      }
      continue;
    }
    const override = libraries.find((library) => library.name === entry.name);
    if (override) {
      const original =
        typeof entry.source === 'string'
          ? path.resolve(root, entry.source)
          : entry.source.env
            ? `env:${entry.source.env}`
            : entry.source.sourceId
              ? sourceRoot(entry.source)
              : path.resolve(checkoutRoot, entry.source.projectPath!);
      override.overrides ??= original;
      override.overriddenSource = {
        root: original,
        owner: entry.owner,
        revision: entry.revision,
      };
      continue;
    }
    const libraryRoot =
      typeof entry.source === 'string'
        ? existingSourceRoot(path.resolve(root, entry.source))
        : sourceRoot(entry.source);
    const identity = inputSourceSnapshot(libraryRoot, excludedRoots);
    const attestedCommit = attestedCommits.get(libraryRoot);
    if (attestedCommit)
      Object.assign(identity, { head: attestedCommit, status: '', dirtyDigest: null });
    if (identity.head && !entry.revision && !attestedCommit) {
      throw new ProjectBindingError(
        'SOURCE_REVISION_MISSING',
        `Library ${entry.name} is a repository source without a pinned revision.`,
        'pin the library revision in project.json',
      );
    }
    checkRevision(entry.revision, identity.head, `library ${entry.name}`);
    libraries.push({
      name: entry.name,
      root: libraryRoot,
      owner: entry.owner,
      revision: entry.revision,
      identity,
    });
  }
  for (const library of libraries) {
    library.provenance = {
      kind: 'library',
      trust: 'unknown',
      name: library.name,
      path: library.root,
      ...(await gitLibraryProvenance(library.root, library.identity)),
    };
  }
  context.target = {
    value: target,
    source: requested ? 'flag' : 'default',
    detail: requested ? '--target' : 'cwd',
  };
  const platform = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined;
    const mapped = options.slotAdapter?.(value);
    if (mapped) return mapped;
    const candidate = adapterForPlatform(value);
    return candidate && (harnessAdapters().has(candidate) || candidate === recipe.adapter)
      ? candidate
      : undefined;
  };
  const adapter =
    flagAdapter(options.tokens, options.positionals) ??
    sourced(
      stringField(runtime, 'adapter') ?? platform(stringField(runtime, 'platform')),
      'binding',
      'runtime-context',
    ) ??
    sourced(platform(slot?.platform), 'slot', 'slot-config') ??
    (harnessAdapters().list().length ? detectedAdapter(target, []) : undefined) ??
    sourced(recipe.adapter ?? options.defaultAdapter, 'default', 'project.json');
  if (adapter) context.adapter = adapter;
  context.project = {
    name: config.name,
    source,
    root,
    configPath: path.join(root, 'project.json'),
    ...(recipe.recordingCapability ? { recordingCapability: recipe.recordingCapability } : {}),
    ...outputPaths,
    ...(app ? { app } : {}),
    domain: recipe.domain,
    template: recipe.template,
    ...(recipe.viewer ? { viewer: recipe.viewer } : {}),
    checks: recipe.checks?.map((check) => ({ ...check, recipe: check.recipe.trim() })),
    ...(recipe.manifest ? { manifest: path.resolve(root, recipe.manifest) } : {}),
    provider,
    libraries,
  };
  projectProviders.set(context, structuredClone(provider));
  projectLibraries.set(context, structuredClone(libraries));
  providerOutputRoots.set(context, excludedRoots);
  if (providerCommit) providerAttestedCommits.set(context, providerCommit);
  return context;
}

/** Executable library authority comes from resolution, never mutable report metadata. */
export function authorizedProjectLibraries(context: HarnessContext): ResolvedProjectLibrary[] {
  const provider = projectProviders.get(context);
  return structuredClone(
    (projectLibraries.get(context) ?? []).filter(
      (library) => provider?.authority === 'configured' || library.origin !== undefined,
    ),
  );
}

/** The shared direct/hosted loader. Source identity is checked before import. */
export async function loadProjectProvider(
  context: HarnessContext,
  options: LoadProjectProviderOptions = {},
): Promise<ProjectProvider> {
  const provider = projectProviders.get(context);
  if (!provider || !context.project) {
    throw new ProjectBindingError(
      'PROVIDER_MISSING',
      'No resolved project provider is available.',
      'resolve a project binding before loading its provider',
    );
  }
  if (
    provider.authority === 'discovered' &&
    !options.authorizedProviders?.some(
      (entry) => entry === provider.ref || entry === provider.module,
    )
  ) {
    throw new ProjectBindingError(
      'PROVIDER_UNAUTHORIZED',
      `Provider ${provider.ref} was discovered but is not authorized.`,
      'install/configure the provider or explicitly authorize its source',
    );
  }
  const current = providerSourceSnapshot(
    provider.root,
    provider.module,
    providerOutputRoots.get(context),
  );
  // Exported locked trees omit .git; retain the resolver's attested commit while
  // rechecking the actual source and delivery bytes before import.
  const attestedCommit = providerAttestedCommits.get(context);
  if (attestedCommit) current.head = attestedCommit;
  if (
    current.head !== provider.identity.head ||
    current.sourceFingerprint !== provider.identity.sourceFingerprint
  ) {
    throw new ProjectBindingError(
      'PROVIDER_SOURCE_CHANGED',
      `Provider ${provider.ref} changed after resolution.`,
      'resolve the current provider again',
    );
  }
  const importedIdentity = importedProviderSources.get(provider.module);
  if (importedIdentity !== undefined && importedIdentity !== current.sourceFingerprint) {
    // ESM dependencies are cached for this process. Refuse to label cached code
    // with a new source identity after another invocation changes the provider.
    throw new ProjectBindingError(
      'PROVIDER_SOURCE_CHANGED',
      `Provider ${provider.ref} changed after it was imported.`,
      'restart the host before loading the changed provider',
    );
  }
  const module = (await import(pathToFileURL(provider.module).href)) as Record<string, unknown>;
  importedProviderSources.set(provider.module, current.sourceFingerprint);
  const createProvider = module[provider.export];
  if (typeof createProvider !== 'function') {
    throw new ProjectBindingError(
      'PROVIDER_INVALID',
      `Provider ${provider.ref} has no ${provider.export} factory.`,
      'export createProvider(context) from the configured module',
    );
  }
  const providerHost = module.providerHost as HarnessHostConfig | undefined;
  const host =
    providerHost || options.host
      ? ({
          ...providerHost,
          ...options.host,
          ...options.hostHints,
          name: options.host?.name ?? 'farmslot recipe',
        } as HarnessHostConfig)
      : undefined;
  if (host) configureHarnessHost(host);
  let providerOptions = { ...options.options, ...options.resolvedOptions };
  if (options.invocation && options.command) {
    if (module.providerCommands !== undefined && !Array.isArray(module.providerCommands)) {
      throw new ProjectBindingError(
        'PROVIDER_INVALID',
        `Provider ${provider.ref} has an invalid command grammar.`,
        'export providerCommands as an array of command contracts',
      );
    }
    const parsed = parseProjectInvocation(
      options.command,
      options.invocation,
      module.providerCommands as readonly ContractedCommand[] | undefined,
    );
    providerOptions = { ...options.options, ...parsed.options, ...options.resolvedOptions };
    options.onParsedInvocation?.({ ...parsed, options: providerOptions });
  }
  const result = (await createProvider({
    ...context,
    ...(host ? { host } : {}),
    command: options.command,
    options: providerOptions,
    libraries: authorizedProjectLibraries(context),
  })) as ProjectProvider;
  if (!result?.runtime || typeof result.runtime.id !== 'string') {
    throw new ProjectBindingError(
      'PROVIDER_INVALID',
      `Provider ${provider.ref} returned no runtime.`,
      'return { runtime } from createProvider',
    );
  }
  const selection = context.adapter?.value;
  if (
    selection &&
    selection !== result.runtime.id &&
    !result.runtime.targets?.includes(selection)
  ) {
    throw new ProjectBindingError(
      'TARGET_INCOMPATIBLE',
      `Provider runtime ${result.runtime.id} does not support ${selection}.`,
      'select a target supported by the project provider',
    );
  }
  const registry = harnessAdapters();
  if (registry.has(result.runtime.id) && registry.get(result.runtime.id) !== result.runtime) {
    throw new ProjectBindingError(
      'PROVIDER_AMBIGUOUS',
      `Runtime ${result.runtime.id} is already registered by another provider.`,
      'use one provider for each runtime id',
    );
  }
  if (!registry.has(result.runtime.id)) registry.register(result.runtime);
  context.adapter = {
    value: result.runtime.id,
    requested: selection ?? result.runtime.id,
    source: context.adapter?.source ?? 'default',
    detail: context.adapter?.detail ?? 'project provider',
  };
  return result;
}

export function readProject(file: string): ProjectConfig {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as ProjectConfig & {
    repo_url?: string;
    default_branch?: string;
    ci: ProjectConfig['ci'] & { local_check?: string };
    paths: ProjectConfig['paths'] & { runtime_dir?: string; artifact_dir?: string };
  };
  // project.json uses the existing pack spelling; registered protocol values
  // already use camelCase. Only the binding's fields need normalization here.
  return {
    ...raw,
    repoUrl: raw.repoUrl ?? raw.repo_url ?? '',
    defaultBranch: raw.defaultBranch ?? raw.default_branch ?? '',
    ci: { ...raw.ci, localCheck: raw.ci?.localCheck ?? raw.ci?.local_check },
    paths: {
      runtimeDir: raw.paths?.runtimeDir || raw.paths?.runtime_dir || '.agent',
      artifactDir: raw.paths?.artifactDir || raw.paths?.artifact_dir || DEFAULT_TASK_DIR,
    },
  };
}

function normalizeDomain(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : undefined;
}

function stringField(value: RuntimeContext | undefined, key: string): string | undefined {
  return typeof value?.[key] === 'string' ? (value[key] as string) : undefined;
}

export interface ResolveSshHostOptions {
  execSsh?: (host: string) => string;
  sshConfigPath?: string;
  readSshConfig?: (configPath: string) => string;
}

const VALID_SSH_HOSTNAME = /^[a-zA-Z0-9.-]+$/u;
const VALID_SSH_HOST_ALIAS = /^[a-zA-Z0-9._-]+$/u;
const MAX_SSH_INCLUDE_DEPTH = 8;
const MAX_SSH_INCLUDE_FILES = 64;
const RECOVERABLE_SSH_STDERR =
  /no user exists for uid|getpwuid|unknown user|cannot determine (?:your )?user name|operation not permitted/iu;

function invalidSshHostError(host: string): ProjectBindingError {
  return new ProjectBindingError(
    'PROJECT_ORIGIN_INVALID',
    `Cannot resolve SSH repository host ${host}.`,
    'check the operator SSH host configuration',
  );
}

function isRecoverableSshFallbackError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as NodeJS.ErrnoException & {
    stderr?: string | Buffer;
    signal?: string | null;
    killed?: boolean;
  };
  if (err.code === 'ENOENT' || err.code === 'EPERM' || err.code === 'EACCES') return true;
  if (err.code === 'ETIMEDOUT' || err.signal != null || err.killed === true) return false;
  const stderr =
    typeof err.stderr === 'string'
      ? err.stderr
      : Buffer.isBuffer(err.stderr)
        ? err.stderr.toString('utf8')
        : '';
  const detail = stderr || (typeof err.message === 'string' ? err.message : '');
  return RECOVERABLE_SSH_STDERR.test(detail);
}

function sshPatternMatches(host: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, '\\$&');
  const regex = new RegExp(`^${escaped.replace(/\*/gu, '.*').replace(/\?/gu, '.')}$`, 'iu');
  return regex.test(host);
}

function sshHostBlockMatches(host: string, patterns: readonly string[]): boolean {
  let matched = false;
  for (const token of patterns) {
    if (!token) continue;
    if (token.startsWith('!')) {
      const negated = token.slice(1);
      if (negated && sshPatternMatches(host, negated)) return false;
    } else if (sshPatternMatches(host, token)) {
      matched = true;
    }
  }
  return matched;
}

function splitSshTokens(rest: string): string[] {
  const tokens: string[] = [];
  for (const match of rest.matchAll(/"([^"]*)"|(\S+)/gu)) {
    const token = match[1] ?? match[2];
    if (token) tokens.push(token);
  }
  return tokens;
}

function globSegmentRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`^${escaped.replace(/\*/gu, '.*').replace(/\?/gu, '.')}$`, 'u');
}

function expandSshIncludePattern(rawPattern: string, baseDir: string): string[] {
  let expanded = rawPattern;
  if (expanded === '~' || expanded.startsWith('~/')) {
    try {
      expanded = path.join(os.homedir(), expanded.slice(2));
    } catch {
      return [];
    }
  }
  const resolved = path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : path.resolve(baseDir, expanded);
  if (!/[*?]/u.test(resolved)) return [resolved];

  const parsed = path.parse(resolved);
  const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let candidates = [parsed.root];
  for (const segment of segments) {
    if (!/[*?]/u.test(segment)) {
      candidates = candidates.map((dir) => path.join(dir, segment));
      continue;
    }
    const regex = globSegmentRegex(segment);
    const next: string[] = [];
    for (const dir of candidates) {
      let entries: string[];
      try {
        entries = fs.readdirSync(dir).sort();
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.startsWith('.') && !segment.startsWith('.')) continue;
        if (regex.test(entry)) next.push(path.join(dir, entry));
      }
    }
    candidates = next;
    if (candidates.length === 0) break;
  }
  return candidates;
}

function readOptionalSshConfigFile(
  filePath: string,
  reader: (configPath: string) => string,
): string | undefined {
  try {
    return reader(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (
      code === 'ENOENT' ||
      code === 'EACCES' ||
      code === 'EPERM' ||
      code === 'ENOTDIR' ||
      code === 'EISDIR'
    ) {
      return undefined;
    }
    throw error;
  }
}

interface SshConfigParseContext {
  baseDir: string;
  reader: (configPath: string) => string;
  activeStack: Set<string>;
  includedCount: number;
}

function canonicalConfigKey(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function parseSshConfigHostName(
  config: string,
  host: string,
  ctx: SshConfigParseContext,
  depth = 0,
  initialBlockState: 'global' | 'matched' = 'global',
): string | undefined {
  let blockState: 'global' | 'matched' | 'unmatched' = initialBlockState;
  for (const rawLine of config.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^([A-Za-z]+)(?:\s*=\s*|\s+)(.+)$/u.exec(trimmed);
    if (!match) continue;
    const keyword = match[1]!.toLowerCase();
    const rest = match[2]!.trim();
    if (keyword === 'host') {
      blockState = sshHostBlockMatches(host, splitSshTokens(rest)) ? 'matched' : 'unmatched';
      continue;
    }
    if (keyword === 'match') {
      blockState = 'unmatched';
      continue;
    }
    if (keyword === 'include' && blockState !== 'unmatched' && depth < MAX_SSH_INCLUDE_DEPTH) {
      const childInitialState = blockState === 'matched' ? 'matched' : 'global';
      for (const pattern of splitSshTokens(rest)) {
        for (const includePath of expandSshIncludePattern(pattern, ctx.baseDir)) {
          if (ctx.includedCount >= MAX_SSH_INCLUDE_FILES) return undefined;
          const key = canonicalConfigKey(includePath);
          if (ctx.activeStack.has(key)) continue;
          const included = readOptionalSshConfigFile(includePath, ctx.reader);
          if (included === undefined) continue;
          ctx.includedCount += 1;
          ctx.activeStack.add(key);
          try {
            const found = parseSshConfigHostName(included, host, ctx, depth + 1, childInitialState);
            if (found) return found;
          } finally {
            ctx.activeStack.delete(key);
          }
        }
      }
      continue;
    }
    if (keyword === 'hostname' && blockState === 'matched') {
      const value = rest.replace(/^"(.*)"$/u, '$1').trim();
      if (value) return value === '%h' ? host : value;
    }
  }
  return undefined;
}

function resolveFallbackSshConfigHostName(
  host: string,
  options: ResolveSshHostOptions,
): string | undefined {
  let configPath = options.sshConfigPath;
  if (!configPath) {
    try {
      configPath = path.join(os.homedir(), '.ssh', 'config');
    } catch {
      return undefined;
    }
  }
  const reader = options.readSshConfig ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  const sshConfig = readOptionalSshConfigFile(configPath, reader);
  if (sshConfig === undefined) return undefined;
  const ctx: SshConfigParseContext = {
    baseDir: path.dirname(configPath),
    reader,
    activeStack: new Set([canonicalConfigKey(configPath)]),
    includedCount: 0,
  };
  return parseSshConfigHostName(sshConfig, host, ctx);
}

export function resolveSshHost(host: string, options: ResolveSshHostOptions = {}): string {
  const runSsh =
    options.execSsh ??
    ((target: string) =>
      execFileSync('ssh', ['-G', '--', target], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 1000,
      }));
  try {
    const config = runSsh(host);
    const resolved = /^hostname (.+)$/mu.exec(config)?.[1]?.trim();
    if (!resolved) throw invalidSshHostError(host);
    return resolved.toLowerCase();
  } catch (error) {
    if (error instanceof ProjectBindingError || !isRecoverableSshFallbackError(error)) throw error;
    if (!VALID_SSH_HOST_ALIAS.test(host) || host.startsWith('-')) throw invalidSshHostError(host);
    const configured = resolveFallbackSshConfigHostName(host, options);
    const candidate = configured ?? host;
    if (!VALID_SSH_HOSTNAME.test(candidate) || candidate.startsWith('-')) {
      throw invalidSshHostError(host);
    }
    return candidate.toLowerCase();
  }
}

function repositoryIdentity(value: string): string {
  if (path.isAbsolute(value)) return pathToFileURL(value).href;
  if (value.startsWith('file:')) return pathToFileURL(fileURLToPath(value)).href;
  const repository = portableRepoIdentity(value);
  if (!repository) return value;
  if (URL.canParse(value)) {
    const url = new URL(value);
    if (['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol))
      return `${url.protocol === 'ssh:' ? resolveSshHost(url.hostname) : url.hostname.toLowerCase()}${url.port ? `:${url.port}` : ''}/${repository}`;
  }
  const scp = /^(?:[^/@:]+@)?([^/:]+):(.+)$/u.exec(value);
  return scp ? `${resolveSshHost(scp[1]!)}/${repository}` : repository;
}

/** The package owning a resolved entry, including entries below nested source/dist directories. */
export function recipePackageRoot(file: string): string {
  let root = path.dirname(file);
  while (!fs.existsSync(path.join(root, 'package.json'))) {
    const parent = path.dirname(root);
    if (parent === root)
      throw new ProjectBindingError(
        'PROVIDER_INVALID',
        'Provider package metadata is missing.',
        'install a valid provider package',
      );
    root = parent;
  }
  return root;
}

function resolveProvider(
  declaration: NonNullable<ProjectConfig['recipe']>['provider'],
  root: string,
  configured: boolean,
  declaredRoot?: string,
  excludedRoots: string[] = [],
  attestedCommit?: string,
): ResolvedProjectBinding['provider'] {
  const file = resolveProviderModule(declaration, declaredRoot ?? root);
  const packageRoot = declaration.package
    ? recipePackageRoot(file)
    : (declaredRoot ?? (within(root, file) ? root : path.dirname(file)));
  const metadata = declaration.package
    ? (JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
        name?: string;
        version?: string;
      })
    : undefined;
  if (metadata && metadata.name !== declaration.package) {
    throw new ProjectBindingError(
      'PROVIDER_SOURCE_MISMATCH',
      `Module ${declaration.module} belongs to ${metadata.name}, not ${declaration.package}.`,
      'use a module exported by the declared provider package',
    );
  }
  const identity = providerSourceSnapshot(packageRoot, file, excludedRoots);
  if (attestedCommit)
    Object.assign(identity, { head: attestedCommit, status: '', dirtyDigest: null });
  checkRevision(declaration.revision, identity.head, 'provider');
  return {
    ref: declaration.module,
    module: fs.realpathSync(file),
    export: declaration.export ?? 'createProvider',
    package: declaration.package,
    version: metadata?.version,
    root: packageRoot,
    revision: declaration.revision,
    identity,
    authority: configured
      ? 'configured'
      : declaration.package && file.includes(`${path.sep}node_modules${path.sep}`)
        ? 'installed'
        : 'discovered',
  };
}

function checkRevision(expected: string | undefined, actual: string | null, label: string): void {
  if (expected && expected !== actual) {
    throw new ProjectBindingError(
      'SOURCE_REVISION_MISMATCH',
      `Configured ${label} revision ${expected} differs from ${actual ?? 'an unversioned source'}.`,
      'use the pinned source revision or update the operator configuration',
    );
  }
}
