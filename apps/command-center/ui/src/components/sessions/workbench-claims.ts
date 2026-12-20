// The capability lease claims under the `#sessions` workbench rail, with their further pages.
import type { ReactiveControllerHost } from 'lit';

import {
  Methods,
  type RuntimeCapabilityClaimEntry,
  type RuntimeCapabilityClaimsResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { ResourceQueryController } from '../shared/resource-query-controller.js';

const PAGE = { limit: 25, waitersPerClaim: 5 };

export class WorkbenchClaims {
  total = 0;
  nextCursor?: string;
  loadingMore = false;

  private first: RuntimeCapabilityClaimEntry[] = [];
  private extra: RuntimeCapabilityClaimEntry[] = [];
  private snapshotId?: string;
  private pendingCursor?: string;
  private appliedCursor?: string;

  private readonly query: ResourceQueryController<RuntimeCapabilityClaimsResult>;
  private readonly moreQuery: ResourceQueryController<RuntimeCapabilityClaimsResult>;

  constructor(private readonly host: ReactiveControllerHost) {
    this.query = new ResourceQueryController<RuntimeCapabilityClaimsResult>(host, ({ data }) => {
      if (data) this.applyFirst(data);
    });
    this.moreQuery = new ResourceQueryController<RuntimeCapabilityClaimsResult>(host, (state) => {
      this.loadingMore = Boolean(this.pendingCursor) && state.status === 'loading';
      if (state.error) {
        this.pendingCursor = undefined;
        this.loadingMore = false;
      }
      if (state.data) this.applyMore(state.data);
      this.host.requestUpdate();
    });
  }

  load(): void {
    this.query.setQuery(
      resourceQuery<RuntimeCapabilityClaimsResult>(Methods.RUNTIME_CAPABILITY_CLAIMS, PAGE),
    );
  }

  all(): RuntimeCapabilityClaimEntry[] {
    return this.extra.length > 0 ? [...this.first, ...this.extra] : this.first;
  }

  loadMore(): void {
    const cursor = this.nextCursor;
    if (!cursor || this.loadingMore) return;
    this.pendingCursor = cursor;
    this.moreQuery.setQuery(
      resourceQuery<RuntimeCapabilityClaimsResult>(Methods.RUNTIME_CAPABILITY_CLAIMS, {
        ...PAGE,
        cursor,
      }),
    );
  }

  private applyFirst(data: RuntimeCapabilityClaimsResult): void {
    const snapshotId = `${data.generatedAt}:${data.total}:${data.claims.map((c) => c.claimKey).join(',')}`;
    if (this.snapshotId !== undefined && this.snapshotId !== snapshotId) {
      this.extra = [];
      this.pendingCursor = undefined;
      this.appliedCursor = undefined;
      this.loadingMore = false;
      this.moreQuery.setQuery(undefined);
    }
    this.snapshotId = snapshotId;
    this.first = data.claims;
    this.total = data.total;
    if (this.extra.length === 0) this.nextCursor = data.nextCursor;
    this.host.requestUpdate();
  }

  private applyMore(data: RuntimeCapabilityClaimsResult): void {
    const pageCursor = this.pendingCursor;
    if (!pageCursor || this.appliedCursor === pageCursor) return;
    this.appliedCursor = pageCursor;
    this.pendingCursor = undefined;
    this.loadingMore = false;
    const seen = new Set(this.all().map((claim) => claim.claimKey));
    const appended = data.claims.filter((claim) => !seen.has(claim.claimKey));
    if (appended.length > 0) this.extra = [...this.extra, ...appended];
    this.nextCursor = data.nextCursor;
    this.total = data.total;
  }
}
