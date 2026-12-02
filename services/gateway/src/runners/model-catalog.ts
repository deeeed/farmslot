import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';

import {
  isPickerCatalogModel,
  type RunnerCatalogModel,
  type RunnerModelCatalogResult,
} from '@farmslot/protocol';

import {
  decodePiModelList,
  decodePiModelReasoning,
  parsePiProviderDiscovery,
  PiModelListFormatError,
} from '../../../../scripts/runners/pi-farmslot-providers.mjs';
import type { SlotVars } from '../core/config.js';

export class ModelCatalogFormatError extends Error {}

export const RUNNER_MODEL_CATALOG_TTL_MS = 5 * 60_000;

/** A runner that can read a structured model catalog. Absent means the capability is unsupported. */
export interface RunnerModelCatalogFileSource {
  /** Catalog files relative to the operator's home directory, merged in order. */
  relativePath: string | readonly string[];
  parse: (data: unknown) => RunnerCatalogModel[];
}

export interface RunnerModelCatalogCommandSource {
  command: string;
  poolPathKey?: 'cursor_path' | 'claude_path' | 'codex_path' | 'grok_path' | 'pi_path';
  args: string[];
  parse: (output: string) => RunnerCatalogModel[];
}

export interface NodeModelCatalogListing extends NodeCatalogModels {
  ids: string[];
  configuredProviders: string[];
  flatCatalog?: boolean;
  strictAccountCatalog?: boolean;
}

/** A listing command every execution node runs itself, through its slots' exec path. */
export interface RunnerModelCatalogNodeSource {
  nodeCommand: string;
  /** Slot var naming the pool's configured executable; `nodeCommand` when unset. */
  slotPathKey: 'piPath' | 'opencodePath' | 'antigravityPath';
  args: string[];
  /** Model ids, `provider/model` or flat account model ids when `flatCatalog` is true. */
  parse: (output: string) => string[] | NodeCatalogModels;
  /** Runner-owned listing command, executed with this node's inherited and pool environment. */
  buildCommand?: (vars: SlotVars, binary: string) => string;
  /** The listed id a requested model launches as, such as Pi's bare `grok-*` as `xai/grok-*`. */
  resolveModel?: (model: string) => string;
  /** Flat account catalogs do not use `provider/model` prefixes and keep every listed model in the picker. */
  flatCatalog?: boolean;
  /** Reject unlisted models against a fresh node listing even when no other node lists them. */
  strictAccountCatalog?: boolean;
}

export type RunnerModelCatalogSource =
  | RunnerModelCatalogFileSource
  | RunnerModelCatalogCommandSource
  | RunnerModelCatalogNodeSource;

const pendingCommands = new Map<string, Promise<RunnerModelCatalogResult>>();

export async function queryRunnerModelCatalog(
  runner: string,
  source: RunnerModelCatalogFileSource | RunnerModelCatalogCommandSource | undefined,
  home = homedir(),
): Promise<RunnerModelCatalogResult> {
  if (!source || !('command' in source)) return readRunnerModelCatalog(runner, source, home);
  const key = JSON.stringify([runner, source.command, source.args]);
  const pending = pendingCommands.get(key);
  if (pending) return pending;
  const request = queryCommandCatalog(runner, source);
  pendingCommands.set(key, request);
  try {
    return await request;
  } finally {
    pendingCommands.delete(key);
  }
}

async function queryCommandCatalog(
  runner: string,
  source: RunnerModelCatalogCommandSource,
): Promise<RunnerModelCatalogResult> {
  let output: string;
  try {
    const { stdout } = await promisify(execFile)(source.command, source.args, {
      timeout: 15000,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      encoding: 'utf8',
    });
    output = stdout;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const failure = error as Omit<NodeJS.ErrnoException, 'code'> & {
      code?: string | number;
      killed?: boolean;
      signal?: string;
    };
    const code = failure.code;
    if (
      !failure.killed &&
      typeof failure.signal !== 'string' &&
      typeof code !== 'number' &&
      !['ENOENT', 'EACCES', 'EPERM', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(String(code))
    )
      throw error;
    return {
      runner,
      status: 'unavailable',
      source: 'catalog-command',
      detail: `Runner catalog command failed (code: ${code ?? 'none'}, signal: ${failure.signal ?? 'none'}, killed: ${failure.killed === true}). Check the runner installation and authentication on the gateway host.`,
      models: [],
    };
  }
  try {
    return { runner, status: 'ready', source: 'catalog-command', models: source.parse(output) };
  } catch (error) {
    if (!(error instanceof ModelCatalogFormatError)) throw error;
    return {
      runner,
      status: 'unavailable',
      source: 'catalog-command',
      detail: error.message,
      models: [],
    };
  }
}

export function parseCursorModelCatalog(output: string): RunnerCatalogModel[] {
  const lines = stripVTControlCharacters(output)
    .split(/\r?\n/)
    .map((line) => line.trim());
  if (!lines.includes('Available models'))
    throw new ModelCatalogFormatError('Missing Cursor model catalog header.');
  const models = new Map<string, RunnerCatalogModel>();
  for (const line of lines.slice(lines.indexOf('Available models') + 1)) {
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._/-]*) - (.+)$/.exec(line);
    if (!match) continue;
    const [, id, label] = match;
    models.set(id, { id, label, reasoningModes: [], listed: true });
  }
  if (!models.size) throw new ModelCatalogFormatError('Cursor model catalog listed no models.');
  return [...models.values()];
}

const UNSUPPORTED_DETAIL = 'This runner does not report a model catalog.';

export function readRunnerModelCatalog(
  runner: string,
  source: RunnerModelCatalogFileSource | undefined,
  home = homedir(),
): RunnerModelCatalogResult {
  if (!source) {
    return {
      runner,
      status: 'unsupported',
      source: 'unsupported',
      detail: UNSUPPORTED_DETAIL,
      models: [],
    };
  }
  const relativePaths =
    typeof source.relativePath === 'string' ? [source.relativePath] : source.relativePath;
  const models = new Map<string, RunnerCatalogModel>();
  let foundFile = false;
  for (const relativePath of relativePaths) {
    let raw: string;
    try {
      raw = readFileSync(join(home, relativePath), 'utf8');
      foundFile = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Catalog files may be optional; report unavailable if every file is absent.
      if (code === 'ENOENT') continue;
      if (code === 'EACCES' || code === 'ENOTDIR')
        return unavailable(runner, `Structured model catalog is not readable (${code}).`);
      throw err;
    }
    try {
      for (const model of source.parse(JSON.parse(raw))) models.set(model.id, model);
    } catch (err) {
      if (err instanceof SyntaxError)
        return unavailable(runner, 'Structured model catalog is not valid JSON.');
      if (err instanceof ModelCatalogFormatError) return unavailable(runner, err.message);
      throw err;
    }
  }
  if (!models.size)
    return unavailable(
      runner,
      foundFile
        ? 'Structured model catalog listed no models.'
        : 'Structured model catalog is not readable (ENOENT).',
    );
  return { runner, status: 'ready', source: 'structured-file', models: [...models.values()] };
}

function unavailable(runner: string, detail: string): RunnerModelCatalogResult {
  return { runner, status: 'unavailable', source: 'structured-file', detail, models: [] };
}

export function parseCodexModelCatalog(data: unknown): RunnerCatalogModel[] {
  const models = arrayField(data, 'models');
  const parsed = models.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.slug !== 'string' || !entry.slug.trim()) return [];
    const levels = Array.isArray(entry.supported_reasoning_levels)
      ? entry.supported_reasoning_levels
      : [];
    const reasoningModes = levels.flatMap((level) => {
      if (!isRecord(level) || typeof level.effort !== 'string' || !level.effort.trim()) return [];
      return [level.effort];
    });
    return [
      {
        id: entry.slug,
        reasoningModes,
        listed: entry.visibility === 'list',
      },
    ];
  });
  if (parsed.length === 0)
    throw new ModelCatalogFormatError('Structured model catalog listed no models.');
  return parsed;
}

export function parseGrokModelCatalog(data: unknown): RunnerCatalogModel[] {
  if (!isRecord(data) || !isRecord(data.models)) {
    throw new ModelCatalogFormatError('Structured model catalog has no models object.');
  }
  const parsed = Object.entries(data.models).flatMap(([id, value]) => {
    if (!id.trim() || !isRecord(value)) return [];
    const info = isRecord(value.info) ? value.info : {};
    const efforts = Array.isArray(info.reasoning_efforts) ? info.reasoning_efforts : [];
    const reasoningModes = efforts.flatMap((effort) => {
      if (!isRecord(effort) || typeof effort.id !== 'string' || !effort.id.trim()) return [];
      return [effort.id];
    });
    return [{ id, reasoningModes, listed: info.hidden !== true }];
  });
  if (parsed.length === 0)
    throw new ModelCatalogFormatError('Structured model catalog listed no models.');
  return parsed;
}

/** Translate the shared Pi decoder's format failures into gateway catalog errors. */
export function parsePiModelList(output: string): string[] {
  try {
    return decodePiModelList(output);
  } catch (error) {
    if (error instanceof PiModelListFormatError) throw new ModelCatalogFormatError(error.message);
    throw error;
  }
}

/** Farmslot's node-local Pi helper reports the models actually registered by discovery. */
export function parsePiModelCatalog(output: string): NodeModelCatalogListing {
  // Raw tables remain valid for callers that list native Pi directly.
  if (!output.trimStart().startsWith('{') || output.includes('farmslot.pi-provider-discovery')) {
    const ids = parsePiModelList(output);
    const reasoning = decodePiModelReasoning(output);
    try {
      return {
        ids,
        configuredProviders: parsePiProviderDiscovery(output, ids).configuredProviders,
        ...(Object.keys(reasoning).length ? { reasoning } : {}),
      };
    } catch (error) {
      if (error instanceof PiModelListFormatError) throw new ModelCatalogFormatError(error.message);
      throw error;
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    throw new ModelCatalogFormatError('Pi model catalog is not valid JSON.');
  }
  if (
    !isRecord(value) ||
    !isModelIds(value.ids) ||
    !value.ids.length ||
    !isRecord(value.aliases) ||
    (value.nativeIds !== undefined && !isModelIds(value.nativeIds)) ||
    (value.configuredProviders !== undefined &&
      (!Array.isArray(value.configuredProviders) ||
        !value.configuredProviders.every(
          (id) => typeof id === 'string' && /^[a-z0-9][\w.-]*$/i.test(id),
        ))) ||
    (value.reasoning !== undefined && !isReasoningMap(value.reasoning)) ||
    (value.nativeReasoning !== undefined && !isReasoningMap(value.nativeReasoning))
  )
    throw new ModelCatalogFormatError('Pi model catalog has invalid models or aliases.');
  const ids: string[] = value.ids;
  const aliases: Record<string, string> = {};
  for (const [alias, canonical] of Object.entries(value.aliases)) {
    if (
      !alias.startsWith('router/') ||
      typeof canonical !== 'string' ||
      !ids.includes(canonical) ||
      ids.includes(alias) ||
      alias.slice(7) !== canonical.slice(canonical.indexOf('/') + 1)
    )
      throw new ModelCatalogFormatError('Pi model catalog has invalid aliases.');
    aliases[alias] = canonical;
  }
  const reasoning = value.reasoning as Record<string, boolean> | undefined;
  const nativeReasoning = value.nativeReasoning as Record<string, boolean> | undefined;
  return {
    ids,
    aliases,
    configuredProviders: value.configuredProviders ?? [],
    ...(value.nativeIds === undefined ? {} : { nativeIds: value.nativeIds }),
    ...(reasoning && Object.keys(reasoning).length ? { reasoning } : {}),
    ...(nativeReasoning && Object.keys(nativeReasoning).length ? { nativeReasoning } : {}),
  };
}

function isReasoningMap(value: unknown): value is Record<string, boolean> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([id, flag]) => typeof id === 'string' && id.trim().length > 0 && typeof flag === 'boolean',
    )
  );
}

function isModelIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((id) => typeof id === 'string' && /^[a-z0-9][\w.-]*\/\S+$/i.test(id))
  );
}

/** `opencode models`: one `provider/model` per line. */
export function parseOpenCodeModelList(output: string): string[] {
  const ids = stripVTControlCharacters(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[a-z0-9][\w.-]*\/\S+$/i.test(line));
  if (!ids.length) throw new ModelCatalogFormatError('OpenCode listed no models.');
  return [...new Set(ids)];
}

/** `agy models`: tab-separated `model-id\tDisplay Name` lines (or two-space aligned on a TTY). */
export function parseAntigravityModelCatalog(output: string): NodeModelCatalogListing {
  const ids: string[] = [];
  const labels: Record<string, string> = {};
  const seen = new Set<string>();
  const lines = stripVTControlCharacters(output)
    .split(/\r?\n/)
    .map((line) => (line.split('\r').at(-1) ?? '').trim());
  for (const line of lines) {
    if (!line) continue;
    const match =
      /^([a-z0-9][a-z0-9._/-]*)\t+(.+)$/i.exec(line) ??
      /^([a-z0-9][a-z0-9._/-]*)\s{2,}(.+)$/i.exec(line);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    labels[id] = label;
  }
  if (!ids.length) throw new ModelCatalogFormatError('Antigravity listed no models.');
  return {
    ids,
    nativeIds: ids,
    labels,
    configuredProviders: [],
    flatCatalog: true,
    strictAccountCatalog: true,
  };
}

interface NodeModelListing {
  nativeIds: readonly string[];
  ids: readonly string[];
  labels: Readonly<Record<string, string>>;
  reasoning: Readonly<Record<string, boolean>>;
  nativeReasoning: Readonly<Record<string, boolean>>;
  flatCatalog: boolean;
  strictAccountCatalog: boolean;
  observedAt?: number;
  shrink?: { signature: string; repeats: number };
  aliases: Readonly<Record<string, string>>;
}

interface NodeModelRecordOptions {
  labels?: Readonly<Record<string, string>>;
  reasoning?: Readonly<Record<string, boolean>>;
  nativeReasoning?: Readonly<Record<string, boolean>>;
  flatCatalog?: boolean;
  strictAccountCatalog?: boolean;
}

/** Last good listing per runner and execution node. Stale data guides placement only. */
export class NodeModelCatalogs {
  private readonly listings = new Map<string, Map<string, NodeModelListing>>();

  record(
    runner: string,
    machine: string,
    ids: readonly string[],
    aliases: Readonly<Record<string, string>> = {},
    nativeIds: readonly string[] = Object.keys(aliases).length ? [] : ids,
    options: NodeModelRecordOptions = {},
  ): void {
    let byNode = this.listings.get(runner);
    if (!byNode) this.listings.set(runner, (byNode = new Map()));
    const reasoning = { ...(options.reasoning ?? {}) };
    const nativeReasoning = options.nativeReasoning
      ? { ...options.nativeReasoning }
      : nativeIds.length
        ? Object.fromEntries(Object.entries(reasoning).filter(([id]) => nativeIds.includes(id)))
        : {};
    byNode.set(machine, {
      ids: [...ids],
      aliases: { ...aliases },
      nativeIds: [...nativeIds],
      labels: { ...(options.labels ?? {}) },
      reasoning,
      nativeReasoning,
      flatCatalog: options.flatCatalog === true,
      strictAccountCatalog: options.strictAccountCatalog === true,
      observedAt: Date.now(),
    });
  }

  /** Confirm large drops from configured providers before replacing the last good listing. */
  accept(runner: string, machine: string, listing: NodeModelCatalogListing): boolean {
    const previous = this.listings.get(runner)?.get(machine);
    const { ids, configuredProviders } = listing;
    if (
      previous &&
      ids.length < previous.ids.length / 2 &&
      previous.ids.some((id) => configuredProviders.includes(id.split('/')[0]) && !ids.includes(id))
    ) {
      const signature = JSON.stringify([...ids].sort());
      const repeats = previous.shrink?.signature === signature ? previous.shrink.repeats + 1 : 1;
      previous.shrink = { signature, repeats };
      if (repeats < 3) return false;
    }
    this.record(runner, machine, ids, listing.aliases, listing.nativeIds, {
      labels: listing.labels,
      reasoning: listing.reasoning,
      nativeReasoning: listing.nativeReasoning,
      flatCatalog: listing.flatCatalog,
      strictAccountCatalog: listing.strictAccountCatalog,
    });
    return true;
  }

  unavailable(runner: string, machine: string): void {
    const listing = this.listings.get(runner)?.get(machine);
    if (listing) listing.observedAt = undefined;
  }

  /** One node's full last good listing; undefined until it has listed. */
  listing(runner: string, machine: string): readonly string[] | undefined {
    const listing = this.listings.get(runner)?.get(machine);
    return listing ? [...listing.ids, ...Object.keys(listing.aliases)] : undefined;
  }

  /** Native registry evidence only; legacy synthesized catalogs cannot establish it. */
  nativeListing(runner: string, machine: string): readonly string[] | undefined {
    return this.listings.get(runner)?.get(machine)?.nativeIds;
  }

  /**
   * Declared reasoning capability for a model.
   * Strictly node-scoped when `machine` is specified; aggregates across nodes only when omitted.
   * Supports unambiguous bare model ids (matching a single `provider/<model>` entry on the node).
   */
  modelReasoning(
    runner: string,
    model: string,
    machine?: string,
    transport: 'tmux' | 'native' = 'tmux',
  ): boolean | undefined {
    const byNode = this.listings.get(runner);
    if (!byNode) return undefined;
    const now = Date.now();
    const isFresh = (entry: NodeModelListing): boolean =>
      entry.observedAt !== undefined && now - entry.observedAt < RUNNER_MODEL_CATALOG_TTL_MS;
    const lookup = (entry: NodeModelListing): boolean | undefined => {
      if (!isFresh(entry)) return undefined;
      const table = transport === 'native' ? entry.nativeReasoning : entry.reasoning;
      const canonical = transport === 'native' ? model : (entry.aliases[model] ?? model);
      const direct = table[canonical] ?? table[model];
      if (direct !== undefined) return direct;
      if (!model.includes('/')) {
        const matches = Object.entries(table).filter(([id]) => {
          const slash = id.indexOf('/');
          return slash > 0 && id.slice(slash + 1) === model;
        });
        if (matches.length === 1) return matches[0]![1];
      }
      return undefined;
    };
    if (machine) {
      const entry = byNode.get(machine);
      return entry ? lookup(entry) : undefined;
    }
    let sawFalse = false;
    for (const [, entry] of [...byNode].sort(([a], [b]) => a.localeCompare(b))) {
      const value = lookup(entry);
      if (value === true) return true;
      if (value === false) sawFalse = true;
    }
    return sawFalse ? false : undefined;
  }

  /** Display names recorded by nodes for this runner, optionally scoped to specific machines. */
  labels(runner: string, machines?: string | Iterable<string>): Record<string, string> {
    const byNode = this.listings.get(runner);
    if (!byNode) return {};
    if (typeof machines === 'string') return { ...(byNode.get(machines)?.labels ?? {}) };
    const allowed = machines ? new Set(machines) : undefined;
    if (allowed && !allowed.size) return {};
    const merged: Record<string, string> = {};
    for (const [machine, entry] of [...byNode].sort(([a], [b]) => a.localeCompare(b))) {
      if (allowed && !allowed.has(machine)) continue;
      for (const [id, label] of Object.entries(entry.labels)) {
        if (!merged[id]) merged[id] = label;
      }
    }
    return merged;
  }

  /** Canonical picker ids, including router ids configured by this node. */
  pickerListing(runner: string, machine: string): readonly string[] | undefined {
    const listing = this.listings.get(runner)?.get(machine);
    if (!listing) return undefined;
    if (listing.flatCatalog) return [...listing.ids];
    const configured = new Set(Object.values(listing.aliases));
    return listing.ids.filter((id) => isPickerCatalogModel(id) || configured.has(id));
  }

  /** Picker models only, each naming its nodes when some node lacks it. */
  result(runner: string): RunnerModelCatalogResult {
    const nodes = [...(this.listings.get(runner) ?? [])].sort(([a], [b]) => a.localeCompare(b));
    if (!nodes.length)
      return {
        runner,
        status: 'unavailable',
        source: 'catalog-command',
        detail: 'No execution node has listed its models yet.',
        models: [],
      };
    const listedOn = new Map<string, string[]>();
    const labelById = new Map<string, string>();
    const reasoningById = new Map<string, boolean>();
    for (const [machine, entry] of nodes) {
      for (const id of this.pickerListing(runner, machine) ?? []) {
        listedOn.set(id, [...(listedOn.get(id) ?? []), machine]);
        const label = entry.labels[id];
        if (label && !labelById.has(id)) labelById.set(id, label);
        const reasoning = entry.reasoning[id];
        if (reasoning === true) reasoningById.set(id, true);
        else if (reasoning === false && !reasoningById.has(id)) reasoningById.set(id, false);
      }
    }
    return {
      runner,
      status: 'ready',
      source: 'catalog-command',
      models: [...listedOn].map(([id, machines]) => ({
        id,
        ...(labelById.has(id) ? { label: labelById.get(id) } : {}),
        reasoningModes: reasoningById.get(id) === false ? ['off'] : [],
        listed: true,
        ...(machines.length < nodes.length ? { nodes: machines } : {}),
      })),
    };
  }

  /** Only a fresh successful listing can refuse a model on this node. */
  blocker(
    runner: string,
    model: string,
    machine: string,
    transport: 'tmux' | 'native' = 'tmux',
  ): string | null {
    const byNode = this.listings.get(runner);
    const listing = byNode?.get(machine);
    const contains = (entry: NodeModelListing) =>
      transport === 'native'
        ? entry.nativeIds.includes(model)
        : entry.ids.includes(model) || Object.hasOwn(entry.aliases, model);
    if (
      !byNode ||
      listing?.observedAt === undefined ||
      Date.now() - listing.observedAt >= RUNNER_MODEL_CATALOG_TTL_MS ||
      contains(listing)
    )
      return null;
    const listedOn = [...byNode]
      .filter(([, entry]) => contains(entry))
      .map(([node]) => node)
      .sort();
    if (listedOn.length) {
      return `${runner} model ${model} is not listed on ${machine}; only on ${listedOn.join(', ')}`;
    }
    return listing.strictAccountCatalog
      ? `${runner} model ${model} is not available for the ${machine} account`
      : null;
  }
}

export const nodeModelCatalogs = new NodeModelCatalogs();

export interface NodeCatalogModels {
  configuredProviders?: string[];
  ids: string[];
  nativeIds?: readonly string[];
  aliases?: Readonly<Record<string, string>>;
  labels?: Readonly<Record<string, string>>;
  reasoning?: Readonly<Record<string, boolean>>;
  nativeReasoning?: Readonly<Record<string, boolean>>;
  flatCatalog?: boolean;
  strictAccountCatalog?: boolean;
}

/** One execution node: `list` resolves the source command's stdout or rejects. */
export interface ModelCatalogNode {
  machine: string;
  list(source: RunnerModelCatalogNodeSource): Promise<string>;
}

export async function queryNodeModelCatalog(
  runner: string,
  source: RunnerModelCatalogNodeSource,
  nodes: readonly ModelCatalogNode[],
  store = nodeModelCatalogs,
): Promise<RunnerModelCatalogResult> {
  await Promise.all(
    nodes.map(async (node) => {
      const listing = await listNodeModels(runner, source, node);
      if (listing && store.accept(runner, node.machine, listing)) return;
      store.unavailable(runner, node.machine);
    }),
  );
  return store.result(runner);
}

/** A failed command or parse leaves the node's last good listing intact. */
export async function listNodeModels(
  runner: string,
  source: RunnerModelCatalogNodeSource,
  node: ModelCatalogNode,
): Promise<NodeModelCatalogListing | undefined> {
  try {
    const listing = source.parse(await node.list(source));
    return Array.isArray(listing)
      ? {
          ids: listing,
          configuredProviders: [],
          flatCatalog: source.flatCatalog,
          strictAccountCatalog: source.strictAccountCatalog,
        }
      : {
          ...listing,
          configuredProviders: listing.configuredProviders ?? [],
          flatCatalog: listing.flatCatalog ?? source.flatCatalog,
          strictAccountCatalog: listing.strictAccountCatalog ?? source.strictAccountCatalog,
        };
  } catch (error) {
    console.warn(
      `[runner-models] ${runner} model list on ${node.machine} failed; keeping its last listing: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

function arrayField(data: unknown, key: string): unknown[] {
  if (!isRecord(data) || !Array.isArray(data[key])) {
    throw new ModelCatalogFormatError(`Structured model catalog has no ${key} array.`);
  }
  return data[key];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
