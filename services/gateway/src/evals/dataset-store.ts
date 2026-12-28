// dataset-store.ts — reusable eval cases and the datasets that list them
//
// `<root>/cases/<caseId>.json` holds each case once; `<root>/manifests/<datasetId>.json` holds a
// dataset's own fields and its case ids. One gateway owns the directory, so it is read once and
// then served from memory, which every write updates after its file is durable.
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type CandidateStrategy,
  type EvalDatasetCase,
  type EvalDatasetCaseInput,
  type EvalDatasetCaseUpsertParams,
  type EvalDatasetCaseUpsertResult,
  type EvalDatasetCreateParams,
  type EvalDatasetGetResult,
  type EvalDatasetListEntry,
  type EvalDatasetManifest,
  type EvalDatasetUpdateParams,
  isEvalDatasetCase,
  isEvalDatasetCaseRef,
  isEvalDatasetManifest,
  isEvalStoreId,
  normalizeRunTags,
  withEvalCaseProvenance,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { writeAtomicText } from '../core/atomic-json.js';
import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';
import { GatewayMethodError } from '../core/method-error.js';

import { canonicalSource, sha256Text, stableJson } from './package-store.js';

interface StoredDataset extends Omit<EvalDatasetManifest, 'items'> {
  caseIds: string[];
}

/** `Wave` and `wave` are one file on macOS, so an id is taken whatever its letter case. */
const idKey = (id: string) => id.toLowerCase();

/** Both maps are keyed by `idKey`; `exactly` finds a record by its exact id. */
interface LoadedStore {
  cases: Map<string, EvalDatasetCase>;
  /** Case id by what makes two cases the same work. */
  caseIdByIdentity: Map<string, string>;
  datasets: Map<string, StoredDataset>;
}

function exactly<T>(records: Map<string, T>, id: string, idOf: (record: T) => string) {
  const record = records.get(idKey(id));
  return record && idOf(record) === id ? record : undefined;
}
const caseIdOf = (entry: EvalDatasetCase) => entry.caseId;
const datasetIdOf = (dataset: StoredDataset) => dataset.datasetId;

function isStoredDataset(value: unknown): value is StoredDataset {
  return (
    typeof value === 'object' &&
    value !== null &&
    'caseIds' in value &&
    Array.isArray(value.caseIds) &&
    value.caseIds.every(isEvalStoreId) &&
    isEvalDatasetManifest({ ...value, items: [] })
  );
}

async function readRecords<T>(
  directory: string,
  valid: (value: unknown) => value is T,
  idOf: (record: T) => string,
): Promise<Map<string, T>> {
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    // Nothing was stored yet.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
  const records = await Promise.all(
    files
      .filter((file) => file.endsWith('.json'))
      .map(async (file): Promise<[string, T]> => {
        const target = path.join(directory, file);
        let value: unknown;
        try {
          value = JSON.parse(await readFile(target, 'utf8'));
        } catch (error) {
          throw new GatewayMethodError(
            'EVAL_DATASET_STORE_INVALID',
            `Unreadable eval dataset record ${target}: ${(error as Error).message}`,
          );
        }
        // Skipping a bad record would let an upsert store the same case twice.
        if (!valid(value) || `${idOf(value)}.json` !== file)
          throw new GatewayMethodError(
            'EVAL_DATASET_STORE_INVALID',
            `Invalid eval dataset record ${target}`,
            { userAction: `Repair or move ${target}, then retry.` },
          );
        return [idKey(idOf(value)), value];
      }),
  );
  const byKey = new Map(records);
  if (byKey.size !== records.length)
    throw new GatewayMethodError(
      'EVAL_DATASET_STORE_INVALID',
      `Two eval dataset records in ${directory} differ only in letter case`,
      { userAction: 'Rename one of them, then retry.' },
    );
  return byKey;
}

function identityOf(
  entry: Pick<
    EvalDatasetCase,
    'project' | 'taskProfile' | 'source' | 'objectiveHash' | 'baseCommit' | 'headCommit'
  >,
): string {
  return sha256Text(
    stableJson({
      project: entry.project,
      taskProfile: entry.taskProfile,
      source: canonicalSource(entry.source),
      objectiveHash: entry.objectiveHash,
      // The range of a review case; absent keys leave every other identity as it was.
      ...(entry.taskProfile === 'review'
        ? {
            baseCommit: entry.baseCommit?.toLowerCase(),
            headCommit: entry.headCommit?.toLowerCase(),
          }
        : {}),
    }),
  );
}

function mergeStrategies(
  stored: readonly CandidateStrategy[],
  incoming: readonly CandidateStrategy[],
): CandidateStrategy[] {
  const byFingerprint = new Map(
    stored.map((strategy) => [strategy.candidateStrategyFingerprint, strategy]),
  );
  for (const strategy of incoming)
    byFingerprint.set(strategy.candidateStrategyFingerprint, strategy);
  return [...byFingerprint.values()];
}

/** The same rules as run tags. A record nobody tagged holds no list, as before tags existed. */
function storedTags(tags: readonly string[] | undefined): string[] | undefined {
  const normalized = normalizeRunTags(tags);
  return normalized.length ? normalized : undefined;
}

function requireId(value: unknown, label: string): string {
  if (isEvalStoreId(value)) return value;
  throw new GatewayMethodError(
    'EVAL_DATASET_INVALID',
    `${label} must be 1-128 letters, digits, dots, dashes or underscores`,
  );
}

function assertMembership(entry: EvalDatasetCase, project: string): void {
  if (entry.project !== project)
    throw new GatewayMethodError(
      'EVAL_CASE_PROJECT_MISMATCH',
      `Case ${entry.caseId} belongs to project ${entry.project}, not ${project}`,
    );
}

function objectiveHashOf(input: EvalDatasetCaseInput): string {
  if (input.objectiveHash?.trim()) return input.objectiveHash.trim();
  if (!input.problemStatement?.trim())
    throw new GatewayMethodError(
      'EVAL_DATASET_INVALID',
      'A case needs a problemStatement or an objectiveHash',
    );
  return createHash('sha256').update(input.problemStatement).digest('hex');
}

/** A stored case is shared, so changing what it asks would relabel other datasets' trials. */
function assertSameWork(
  stored: EvalDatasetCase,
  input: EvalDatasetCaseInput,
  objectiveHash: string,
): void {
  const changed = [
    stored.objectiveHash !== objectiveHash && 'objectiveHash',
    stored.problemStatement !== undefined &&
      input.problemStatement !== undefined &&
      stored.problemStatement !== input.problemStatement &&
      'problemStatement',
    identityOf(stored) !== identityOf({ ...stored, ...input, objectiveHash }) &&
      stored.objectiveHash === objectiveHash &&
      (input.taskProfile === 'review'
        ? 'commit range, source or taskProfile'
        : 'source or taskProfile'),
  ].filter(Boolean);
  if (changed.length)
    throw new GatewayMethodError(
      'EVAL_CASE_CONFLICT',
      `Case ${stored.caseId} is already stored with a different ${changed.join(' and ')}`,
      { userAction: 'Omit caseId, or use a new one, to store this as a separate case.' },
    );
}

export class EvalDatasetStore {
  private loaded: Promise<LoadedStore> | undefined;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly root: string) {}

  private load(): Promise<LoadedStore> {
    if (!this.loaded) {
      const loading = this.read();
      this.loaded = loading;
      // A failed read is not the store: the next call reads the repaired files.
      loading.catch(() => {
        if (this.loaded === loading) this.loaded = undefined;
      });
    }
    return this.loaded;
  }

  private async read(): Promise<LoadedStore> {
    const [cases, datasets] = await Promise.all([
      readRecords(path.join(this.root, 'cases'), isEvalDatasetCase, caseIdOf),
      readRecords(path.join(this.root, 'manifests'), isStoredDataset, datasetIdOf),
    ]);
    for (const dataset of datasets.values()) {
      const missing = dataset.caseIds.find((caseId) => !exactly(cases, caseId, caseIdOf));
      if (missing)
        throw new GatewayMethodError(
          'EVAL_DATASET_STORE_INVALID',
          `Dataset ${dataset.datasetId} lists case ${missing}, which is not stored in ${this.root}`,
        );
    }
    return {
      cases,
      datasets,
      caseIdByIdentity: new Map([...cases.values()].map((c) => [identityOf(c), c.caseId])),
    };
  }

  /** One mutation at a time, so a read-modify-write never loses another caller's case. */
  private mutate<T>(operation: (store: LoadedStore) => Promise<T>): Promise<T> {
    const result = this.writes.then(async () => operation(await this.load()));
    // The caller gets the failure from `result`; the next mutation only waits for it to settle.
    this.writes = Promise.allSettled([result]);
    return result;
  }

  private async saveDataset(store: LoadedStore, dataset: StoredDataset): Promise<void> {
    await writeAtomicText(
      path.join(this.root, 'manifests', `${dataset.datasetId}.json`),
      `${JSON.stringify(dataset, null, 2)}\n`,
    );
    store.datasets.set(idKey(dataset.datasetId), dataset);
  }

  private async saveCase(store: LoadedStore, entry: EvalDatasetCase): Promise<void> {
    await writeAtomicText(
      path.join(this.root, 'cases', `${entry.caseId}.json`),
      `${JSON.stringify(entry, null, 2)}\n`,
    );
    store.cases.set(idKey(entry.caseId), entry);
    store.caseIdByIdentity.set(identityOf(entry), entry.caseId);
  }

  private dataset(store: LoadedStore, datasetId: string): StoredDataset {
    const dataset = exactly(store.datasets, requireId(datasetId, 'datasetId'), datasetIdOf);
    if (dataset) return dataset;
    throw new GatewayMethodError('EVAL_DATASET_NOT_FOUND', `Eval dataset not found: ${datasetId}`, {
      userAction: 'List datasets with `farmslot eval dataset list`.',
    });
  }

  private storedCase(store: LoadedStore, caseId: string): EvalDatasetCase {
    const entry = exactly(store.cases, requireId(caseId, 'caseId'), caseIdOf);
    if (!entry)
      throw new GatewayMethodError('EVAL_CASE_NOT_FOUND', `Eval case not found: ${caseId}`);
    return entry;
  }

  private casesOf(store: LoadedStore, caseIds: readonly string[]): EvalDatasetCase[] {
    return caseIds.map((caseId) => this.storedCase(store, caseId));
  }

  private view(store: LoadedStore, dataset: StoredDataset): EvalDatasetGetResult {
    const { caseIds, ...fields } = dataset;
    const cases = this.casesOf(store, caseIds);
    return structuredClone({
      dataset: {
        ...fields,
        items: cases.map((entry) => ({
          datasetItemId: entry.caseId,
          label: entry.label,
          source: entry.source,
          taskProfile: entry.taskProfile,
          objective: entry.problemStatement,
          objectiveHash: entry.objectiveHash,
          metadata: entry.metadata,
        })),
      },
      cases,
    });
  }

  async get(datasetId: string): Promise<EvalDatasetGetResult> {
    const store = await this.load();
    return this.view(store, this.dataset(store, datasetId));
  }

  async list(project?: string, includeCases = false): Promise<EvalDatasetListEntry[]> {
    const store = await this.load();
    return [...store.datasets.values()]
      .filter((dataset) => project === undefined || dataset.project === project)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(({ caseIds, ...fields }) =>
        structuredClone({
          ...fields,
          caseCount: caseIds.length,
          ...(includeCases ? { cases: this.casesOf(store, caseIds) } : {}),
        }),
      );
  }

  create(params: EvalDatasetCreateParams): Promise<EvalDatasetManifest> {
    return this.mutate(async (store) => {
      const datasetId = requireId(params.datasetId ?? `dataset-${randomUUID()}`, 'datasetId');
      const taken = store.datasets.get(idKey(datasetId));
      if (taken)
        throw new GatewayMethodError(
          'EVAL_DATASET_EXISTS',
          `Eval dataset already exists: ${taken.datasetId}`,
        );
      const caseIds = [...new Set(params.caseIds ?? [])];
      for (const caseId of caseIds)
        assertMembership(this.storedCase(store, caseId), params.project);
      const now = new Date().toISOString();
      const dataset: unknown = {
        version: 1,
        kind: 'eval-dataset',
        datasetId,
        createdAt: now,
        updatedAt: now,
        project: params.project,
        label: params.label,
        description: params.description,
        tags: storedTags(params.tags),
        metadata: params.metadata,
        caseIds,
      };
      if (!isStoredDataset(dataset))
        throw new GatewayMethodError(
          'EVAL_DATASET_INVALID',
          'A dataset needs a project and a label, with text or scalar metadata only',
        );
      await this.saveDataset(store, dataset);
      return this.view(store, dataset).dataset;
    });
  }

  update(params: EvalDatasetUpdateParams): Promise<EvalDatasetManifest> {
    return this.mutate(async (store) => {
      const dataset = this.dataset(store, params.datasetId);
      const next: StoredDataset = {
        ...dataset,
        ...(params.label === undefined ? {} : { label: params.label }),
        ...(params.description === undefined
          ? {}
          : { description: params.description.trim() || undefined }),
        ...(params.tags === undefined ? {} : { tags: storedTags(params.tags) }),
        updatedAt: new Date().toISOString(),
      };
      await this.saveDataset(store, next);
      return this.view(store, next).dataset;
    });
  }

  upsertCase(params: EvalDatasetCaseUpsertParams): Promise<EvalDatasetCaseUpsertResult> {
    return this.mutate(async (store) => {
      const dataset = this.dataset(store, params.datasetId);
      const input: EvalDatasetCaseInput = isEvalDatasetCaseRef(params.case)
        ? this.storedCase(store, params.case.caseId)
        : params.case;
      const { project } = dataset;
      const objectiveHash = objectiveHashOf(input);
      const identity = identityOf({ ...input, project, objectiveHash });
      const known = store.caseIdByIdentity.get(identity);
      if (input.caseId !== undefined && known && known !== input.caseId)
        throw new GatewayMethodError(
          'EVAL_CASE_CONFLICT',
          `Case ${known} already stores this work; ${input.caseId} would duplicate it`,
          { userAction: `Upsert ${known}, or omit caseId.` },
        );
      const caseId = requireId(input.caseId ?? known ?? `case-${identity.slice(0, 20)}`, 'caseId');
      // By key: an id that differs only in letter case fails the same-work check below.
      const existing = store.cases.get(idKey(caseId));
      if (existing) {
        assertMembership(existing, project);
        assertSameWork(existing, input, objectiveHash);
      }
      const now = new Date().toISOString();
      // JSON drops undefined fields, so an omitted one keeps its stored value.
      const supplied = JSON.parse(JSON.stringify(input)) as typeof input;
      const entry: unknown = {
        ...existing,
        ...supplied,
        tags: storedTags(params.tags ?? supplied.tags ?? existing?.tags),
        ...(params.metadataPatch
          ? {
              metadata: withEvalCaseProvenance(
                supplied.metadata ?? existing?.metadata,
                params.metadataPatch,
              ),
            }
          : {}),
        version: 1,
        kind: 'eval-case',
        caseId,
        project,
        objectiveHash,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        candidateStrategies: mergeStrategies(
          existing?.candidateStrategies ?? [],
          input.candidateStrategies ?? [],
        ),
      };
      if (!isEvalDatasetCase(entry))
        throw new GatewayMethodError('EVAL_DATASET_INVALID', `Case ${caseId} has invalid fields`);
      // The case lands first: a crash before the manifest leaves a reusable case, not a dead id.
      await this.saveCase(store, entry);
      const listed = dataset.caseIds.includes(caseId);
      const next = {
        ...dataset,
        updatedAt: now,
        caseIds: listed ? dataset.caseIds : [...dataset.caseIds, caseId],
      };
      await this.saveDataset(store, next);
      return {
        dataset: this.view(store, next).dataset,
        case: structuredClone(entry),
        outcome: !existing ? 'created' : listed ? 'updated' : 'reused',
      };
    });
  }
}

function datasetStoreRoot(): string {
  const paths = currentFarmPaths('gateway');
  return paths.layout === 'legacy' &&
    !paths.envOverrides.includes('FARMSLOT_EVAL_DATASET_STORE_DIR') &&
    isGatewayTestProcess(process.env, process.argv)
    ? isolatedTestPath('farmslot-test-eval-datasets')
    : paths.state.evalDatasets;
}

let current: { root: string; store: EvalDatasetStore } | undefined;

/** The gateway's one store; a changed root (a test or a switched home) opens another. */
export function evalDatasetStore(): EvalDatasetStore {
  const root = datasetStoreRoot();
  if (current?.root !== root) current = { root, store: new EvalDatasetStore(root) };
  return current.store;
}
