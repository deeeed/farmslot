// The cases of every stored dataset, which counting live trials or marking a target as saved needs.
// The dataset list brings them along; a gateway from before `includeCases` names only how many there
// are, so each of its datasets is read on its own.
import type { ReactiveController, ReactiveControllerHost } from 'lit';

import {
  type EvalDatasetGetResult,
  type EvalDatasetListEntry,
  type EvalDatasetListResult,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { ResourceQueryController } from '../shared/resource-query-controller.js';

import type { EvalStoredDataset } from './eval-live-trials.js';

/** The list to give `StoredDatasetsController`: every dataset with its cases, in one read. */
export const storedDatasetsQuery = () =>
  resourceQuery<EvalDatasetListResult>(Methods.EVAL_DATASET_LIST, { includeCases: true });

/**
 * The newest of what the list brought and of the dataset's own read, which alone has references.
 * Either can be behind the other: the list is not read again when a dataset opens, and a read
 * that Launch still holds does not follow a case saved elsewhere since.
 */
export function newestStoredDataset(
  listed: EvalDatasetListEntry | undefined,
  own: EvalDatasetGetResult | undefined,
): EvalStoredDataset | undefined {
  if (!listed?.cases) return own;
  const held = own?.dataset.datasetId === listed.datasetId ? own : undefined;
  if (held && held.dataset.updatedAt >= listed.updatedAt) return held;
  const { cases, ...dataset } = listed;
  return { dataset, cases, references: held?.references };
}

/** The newest snapshot of one dataset, by its id. */
export function storedDataset(
  list: EvalDatasetListResult | undefined,
  datasetId: string,
  own: EvalDatasetGetResult | undefined,
): EvalStoredDataset | undefined {
  const listed = list?.datasets.find((entry) => entry.datasetId === datasetId);
  return newestStoredDataset(listed, own?.dataset.datasetId === datasetId ? own : undefined);
}

const NONE: readonly EvalDatasetListEntry[] = [];

interface Held {
  updatedAt: string;
  read: ResourceQueryController<EvalDatasetGetResult>;
}

export class StoredDatasetsController implements ReactiveController {
  private listed = NONE;
  private own?: EvalDatasetGetResult;
  private readonly inline = new Map<string, EvalStoredDataset>();
  /** Datasets listed without cases: one cached read each, repeated only when the list shows a change. */
  private readonly held = new Map<string, Held>();

  constructor(private readonly host: ReactiveControllerHost) {
    host.addController(this);
  }

  hostConnected(): void {}

  /** Without a list nothing is known: its owner may have lost the right to read it. */
  sync(datasets = NONE, own?: EvalDatasetGetResult): void {
    if (datasets === this.listed && own === this.own) return;
    this.listed = datasets;
    this.own = own;
    this.inline.clear();
    for (const entry of datasets) {
      const dataset = entry.cases && newestStoredDataset(entry, own);
      if (dataset) this.inline.set(entry.datasetId, dataset);
    }
    const unread = datasets.filter(({ cases }) => !cases);
    this.release(new Set(unread.map(({ datasetId }) => datasetId)));
    for (const dataset of unread) this.read(dataset);
  }

  private release(wanted: ReadonlySet<string>): void {
    for (const [datasetId, { read }] of this.held)
      if (!wanted.has(datasetId)) {
        this.held.delete(datasetId);
        this.host.removeController(read);
        read.hostDisconnected();
      }
  }

  private read({ datasetId, updatedAt }: EvalDatasetListEntry): void {
    const held = this.held.get(datasetId);
    if (!held) {
      const read = new ResourceQueryController<EvalDatasetGetResult>(this.host);
      read.setQuery(resourceQuery(Methods.EVAL_DATASET_GET, { datasetId }));
      this.held.set(datasetId, { updatedAt, read });
    } else if (held.updatedAt !== updatedAt) {
      held.updatedAt = updatedAt;
      void held.read.retry();
    }
  }

  get(datasetId: string): EvalStoredDataset | undefined {
    return this.inline.get(datasetId) ?? this.held.get(datasetId)?.read.state.data;
  }

  error(datasetId: string): string {
    return this.held.get(datasetId)?.read.state.error?.message ?? '';
  }

  /** Every dataset read so far. */
  get all(): EvalStoredDataset[] {
    return this.listed.flatMap(({ datasetId }) => this.get(datasetId) ?? []);
  }

  /** Datasets whose cases are not known: still being read, or refused. */
  get unread(): number {
    return this.listed.filter(({ datasetId }) => !this.get(datasetId)).length;
  }
}
