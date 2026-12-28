// The cases of every stored dataset. The list names only how many there are, and counting live
// trials or marking a target as saved needs what each one is.
import type { ReactiveController, ReactiveControllerHost } from 'lit';

import { type EvalDatasetGetResult, type EvalDatasetSummary, Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { ResourceQueryController } from '../shared/resource-query-controller.js';

interface Held {
  updatedAt: string;
  read: ResourceQueryController<EvalDatasetGetResult>;
}

/** One cached read per dataset, repeated only for a dataset the list shows as changed. */
export class StoredDatasetsController implements ReactiveController {
  private readonly held = new Map<string, Held>();

  constructor(private readonly host: ReactiveControllerHost) {
    host.addController(this);
  }

  hostConnected(): void {}

  sync(datasets: readonly EvalDatasetSummary[]): void {
    const listed = new Set(datasets.map(({ datasetId }) => datasetId));
    for (const [datasetId, { read }] of this.held)
      if (!listed.has(datasetId)) {
        this.held.delete(datasetId);
        this.host.removeController(read);
        read.hostDisconnected();
      }
    for (const { datasetId, updatedAt } of datasets) {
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
  }

  get(datasetId: string): EvalDatasetGetResult | undefined {
    return this.held.get(datasetId)?.read.state.data;
  }

  error(datasetId: string): string {
    return this.held.get(datasetId)?.read.state.error?.message ?? '';
  }

  /** Every dataset read so far. */
  get all(): EvalDatasetGetResult[] {
    return [...this.held.values()].flatMap(({ read }) => read.state.data ?? []);
  }

  /** Datasets whose cases are not known: still being read, or refused. */
  get unread(): number {
    return [...this.held.values()].filter(({ read }) => !read.state.data).length;
  }
}
