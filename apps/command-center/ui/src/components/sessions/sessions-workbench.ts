// ADR-080 Part A: Lazy `#sessions` master-detail workbench component.
import { html, LitElement, type PropertyValues } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  chooseWorkbenchFacet,
  chooseWorkbenchKind,
  DEFAULT_SESSION_GROUP,
  Methods,
  resolveActiveInspectorPane,
  type RuntimeCapabilityClaimEntry,
  type RuntimeCapabilityClaimsResult,
  SESSION_GROUP_FIELD,
  SESSION_SEARCH_FIELD,
  type SessionGroupMode,
  type ViewStateField,
  type ViewStateHistory,
  viewTextField,
  WORKBENCH_FACET_FIELD,
  WORKBENCH_KIND_FIELD,
  WORKBENCH_PANE_FIELD,
  WORKBENCH_SEL_FIELD,
  type WorkbenchEntityDetail,
  type WorkbenchFacet,
  type WorkbenchFacetCounts,
  type WorkbenchFilterChoice,
  type WorkbenchGetResult,
  type WorkbenchInspectorPane,
  type WorkbenchKindFilter,
  type WorkbenchListParams,
  type WorkbenchListResult,
  type WorkbenchRecord,
  type WorkbenchRowKey,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { writeSessionsWorkbenchEnabled } from '../../utils/ui-preferences-storage.js';
import { browserViewState, viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { renderWorkbenchInspector } from './workbench-inspector.js';
import { renderWorkbenchRail } from './workbench-rail.js';
import { workbenchStyles } from './workbench-styles.js';

const EMPTY_COUNTS: WorkbenchFacetCounts = {
  all: 0,
  'needs-you': 0,
  runs: 0,
  chats: 0,
  tmux: 0,
  'holding-device': 0,
};

const SEARCH_DEBOUNCE_MS = 180;

@customElement('sessions-workbench')
export class SessionsWorkbench extends LitElement {
  @state() private _groupMode: SessionGroupMode = DEFAULT_SESSION_GROUP;
  @state() private _facet: WorkbenchFacet = 'all';
  @state() private _kind: WorkbenchKindFilter = 'all';
  @state() private _query = '';
  @state() private _debouncedQuery = '';
  @state() private _selectedKey = '';
  @state() private _activePane: WorkbenchInspectorPane | '' = '';

  @state() private _rows: WorkbenchRecord[] = [];
  @state() private _extraRows: WorkbenchRecord[] = [];
  @state() private _listNextCursor?: string;
  @state() private _listTotal = 0;
  @state() private _loadingMoreRows = false;
  @state() private _counts: WorkbenchFacetCounts = EMPTY_COUNTS;
  @state() private _claims: RuntimeCapabilityClaimEntry[] = [];
  @state() private _extraClaims: RuntimeCapabilityClaimEntry[] = [];
  @state() private _claimsNextCursor?: string;
  @state() private _claimsTotal = 0;
  @state() private _loadingMoreClaims = false;
  @state() private _detail: WorkbenchEntityDetail | null = null;
  @state() private _detailRecord: WorkbenchRecord | null = null;
  @state() private _listError = '';
  @state() private _detailError = '';
  @state() private _listLoading = false;
  @state() private _detailLoading = false;

  private _searchTimer?: ReturnType<typeof setTimeout>;
  private _listRevision?: string;
  private _claimsSnapshotId?: string;
  private _appliedListCursor?: string;
  private _appliedClaimsCursor?: string;

  static styles = [workbenchStyles];

  readonly viewBindings = new ViewStateBindings(this, [
    viewBinding(
      SESSION_GROUP_FIELD,
      () => this._groupMode,
      (value) => {
        this._groupMode = value;
      },
    ),
    viewBinding(
      WORKBENCH_FACET_FIELD,
      () => this._facet,
      (value) => {
        this._facet = value;
      },
    ),
    viewBinding(
      WORKBENCH_KIND_FIELD,
      () => this._kind,
      (value) => {
        this._kind = value;
      },
    ),
    viewBinding(
      WORKBENCH_SEL_FIELD,
      () => this._selectedKey,
      (value) => {
        this._selectedKey = value;
      },
    ),
    viewBinding(
      WORKBENCH_PANE_FIELD,
      () => this._activePane,
      (value) => {
        this._activePane = value;
      },
    ),
    {
      restore: (values) => {
        const next = values.get(SESSION_SEARCH_FIELD);
        if (next === this._query) return false;
        // Text still waiting to be searched must not undo Back.
        clearTimeout(this._searchTimer);
        this._query = next;
        this._debouncedQuery = next;
        return true;
      },
      persist: () => undefined,
    },
  ]);

  readonly listQuery = new ResourceQueryController<WorkbenchListResult>(this, (state) => {
    this._listLoading = state.status === 'loading';
    this._listError = state.error ? state.error.message : '';
    const data = state.data;
    if (!data || data.stale) return;
    if (this._listRevision !== undefined && this._listRevision !== data.revision) {
      this._extraRows = [];
      this._appliedListCursor = undefined;
      this.listMoreQuery.setQuery(undefined);
    }
    this._listRevision = data.revision;
    this._rows = data.rows;
    this._counts = data.counts;
    this._listTotal = data.total;
    if (this._extraRows.length === 0) {
      this._listNextCursor = data.nextCursor;
    }
  });

  readonly listMoreQuery = new ResourceQueryController<WorkbenchListResult>(this, (state) => {
    this._loadingMoreRows = Boolean(this._pendingListCursor) && state.status === 'loading';
    if (state.error) {
      this._listError = state.error.message;
      this._pendingListCursor = undefined;
      this._loadingMoreRows = false;
    }
    const data = state.data;
    if (!data) return;
    if (data.stale) {
      // Revision moved under a continuation cursor: reset appended pages and refresh page 1.
      this._extraRows = [];
      this._pendingListCursor = undefined;
      this._appliedListCursor = undefined;
      this._loadingMoreRows = false;
      this.listMoreQuery.setQuery(undefined);
      void this.listQuery.retry();
      return;
    }
    const pageCursor = this._pendingListCursor;
    if (!pageCursor || this._appliedListCursor === pageCursor) return;
    this._appliedListCursor = pageCursor;
    this._pendingListCursor = undefined;
    this._loadingMoreRows = false;
    const seen = new Set([
      ...this._rows.map((row) => row.key),
      ...this._extraRows.map((row) => row.key),
    ]);
    const appended = data.rows.filter((row) => !seen.has(row.key));
    if (appended.length > 0) this._extraRows = [...this._extraRows, ...appended];
    this._listNextCursor = data.nextCursor;
    this._listTotal = data.total;
  });

  private _pendingListCursor?: string;
  private _pendingClaimsCursor?: string;

  readonly detailQuery = new ResourceQueryController<WorkbenchGetResult>(this, (state) => {
    this._detailLoading = state.status === 'loading';
    this._detailError = state.error ? state.error.message : '';
    if (!state.data) {
      this._detail = null;
      this._detailRecord = null;
      return;
    }
    this._detailRecord = state.data.record;
    this._detail = state.data.detail;
  });

  readonly claimsQuery = new ResourceQueryController<RuntimeCapabilityClaimsResult>(
    this,
    (state) => {
      const data = state.data;
      if (!data) return;
      const snapshotId = `${data.generatedAt}:${data.total}:${data.claims.map((c) => c.claimKey).join(',')}`;
      if (this._claimsSnapshotId !== undefined && this._claimsSnapshotId !== snapshotId) {
        this._extraClaims = [];
        this._pendingClaimsCursor = undefined;
        this._appliedClaimsCursor = undefined;
        this._loadingMoreClaims = false;
        this.claimsMoreQuery.setQuery(undefined);
      }
      this._claimsSnapshotId = snapshotId;
      this._claims = data.claims;
      this._claimsTotal = data.total;
      if (this._extraClaims.length === 0) {
        this._claimsNextCursor = data.nextCursor;
      }
    },
  );

  readonly claimsMoreQuery = new ResourceQueryController<RuntimeCapabilityClaimsResult>(
    this,
    (state) => {
      this._loadingMoreClaims = Boolean(this._pendingClaimsCursor) && state.status === 'loading';
      if (state.error) {
        this._pendingClaimsCursor = undefined;
        this._loadingMoreClaims = false;
      }
      const data = state.data;
      if (!data) return;
      const pageCursor = this._pendingClaimsCursor;
      if (!pageCursor || this._appliedClaimsCursor === pageCursor) return;
      this._appliedClaimsCursor = pageCursor;
      this._pendingClaimsCursor = undefined;
      this._loadingMoreClaims = false;
      const seen = new Set([
        ...this._claims.map((claim) => claim.claimKey),
        ...this._extraClaims.map((claim) => claim.claimKey),
      ]);
      const appended = data.claims.filter((claim) => !seen.has(claim.claimKey));
      if (appended.length > 0) this._extraClaims = [...this._extraClaims, ...appended];
      this._claimsNextCursor = data.nextCursor;
      this._claimsTotal = data.total;
    },
  );

  override connectedCallback(): void {
    super.connectedCallback();
    this._debouncedQuery = this._query;
    this._syncListQuery();
    this._syncDetailQuery();
    this.claimsQuery.setQuery(
      resourceQuery<RuntimeCapabilityClaimsResult>(Methods.RUNTIME_CAPABILITY_CLAIMS, {
        limit: 25,
        waitersPerClaim: 5,
      }),
    );
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    clearTimeout(this._searchTimer);
    this._searchTimer = undefined;
  }

  protected override updated(changed: PropertyValues): void {
    if (changed.has('_facet') || changed.has('_kind') || changed.has('_debouncedQuery')) {
      this._syncListQuery();
    }
    if (changed.has('_selectedKey')) {
      this._syncDetailQuery();
    }
  }

  private _baseListParams(): WorkbenchListParams {
    return {
      ...(this._facet !== 'all' ? { facet: this._facet } : {}),
      ...(this._kind !== 'all' ? { kind: this._kind } : {}),
      ...(this._debouncedQuery.trim() ? { query: this._debouncedQuery.trim() } : {}),
      limit: 100,
    };
  }

  private _syncListQuery(): void {
    this._extraRows = [];
    this._listNextCursor = undefined;
    this._pendingListCursor = undefined;
    this._appliedListCursor = undefined;
    this.listMoreQuery.setQuery(undefined);
    this.listQuery.setQuery(
      resourceQuery<WorkbenchListResult>(Methods.WORKBENCH_LIST, this._baseListParams()),
    );
  }

  private _loadMoreRows(): void {
    const cursor = this._listNextCursor;
    if (!cursor || this._loadingMoreRows) return;
    this._pendingListCursor = cursor;
    this.listMoreQuery.setQuery(
      resourceQuery<WorkbenchListResult>(Methods.WORKBENCH_LIST, {
        ...this._baseListParams(),
        cursor,
      }),
    );
  }

  private _loadMoreClaims(): void {
    const cursor = this._claimsNextCursor;
    if (!cursor || this._loadingMoreClaims) return;
    this._pendingClaimsCursor = cursor;
    this.claimsMoreQuery.setQuery(
      resourceQuery<RuntimeCapabilityClaimsResult>(Methods.RUNTIME_CAPABILITY_CLAIMS, {
        limit: 25,
        waitersPerClaim: 5,
        cursor,
      }),
    );
  }

  private _syncDetailQuery(): void {
    const key = this._selectedKey.trim();
    if (!key) {
      this.detailQuery.setQuery(undefined);
      this._detail = null;
      this._detailRecord = null;
      this._detailError = '';
      return;
    }
    this.detailQuery.setQuery(resourceQuery<WorkbenchGetResult>(Methods.WORKBENCH_GET, { key }));
  }

  private _applyFilter({ facet, kind }: WorkbenchFilterChoice): void {
    this._facet = facet;
    this._kind = kind;
  }

  /** The address must stop naming a workbench view, or a reload would open it again. */
  private _switchToClassic(): void {
    this._applyFilter({ facet: 'all', kind: 'all' });
    this._selectedKey = '';
    this._activePane = '';
    browserViewState.update((values) => {
      values.set(viewTextField(WORKBENCH_FACET_FIELD.key), '');
      values.set(WORKBENCH_KIND_FIELD, this._kind);
      values.set(WORKBENCH_SEL_FIELD, this._selectedKey);
      values.set(WORKBENCH_PANE_FIELD, this._activePane);
    });
    writeSessionsWorkbenchEnabled(false);
  }

  /** Search and grouping also exist in the terminals, so their address names the workbench. */
  private _recordShared<T>(field: ViewStateField<T>, value: T, history: ViewStateHistory): void {
    browserViewState.update((values) => {
      values.set(field, value);
      values.set(WORKBENCH_FACET_FIELD, this._facet);
    }, history);
  }

  private _handleQueryInput(next: string): void {
    this._query = next;
    this._recordShared(SESSION_SEARCH_FIELD, next, 'replace');
    clearTimeout(this._searchTimer);
    this._searchTimer = setTimeout(() => {
      this._debouncedQuery = next;
    }, SEARCH_DEBOUNCE_MS);
  }

  private _allRows(): WorkbenchRecord[] {
    return this._extraRows.length > 0 ? [...this._rows, ...this._extraRows] : this._rows;
  }

  private _allClaims(): RuntimeCapabilityClaimEntry[] {
    return this._extraClaims.length > 0 ? [...this._claims, ...this._extraClaims] : this._claims;
  }

  private _selectRow(key: WorkbenchRowKey): void {
    this._selectedKey = key;
    const match = this._allRows().find((row) => row.key === key);
    if (match) {
      const resolved = resolveActiveInspectorPane(match, this._activePane);
      if (resolved !== this._activePane) this._activePane = resolved;
    }
  }

  /** After an answer or an edit made here: the row and its detail show what the target says now. */
  private readonly _reread = (): void => {
    void this.detailQuery.retry();
    void this.listQuery.retry();
  };

  override render() {
    const allRows = this._allRows();
    const allClaims = this._allClaims();
    const selectedRecord =
      this._detailRecord && this._detailRecord.key === this._selectedKey
        ? this._detailRecord
        : (allRows.find((row) => row.key === this._selectedKey) ?? null);

    return html`<div
      class="wb-shell"
      data-testid="sessions-workbench"
      @workbench-changed=${this._reread}
    >
      ${renderWorkbenchRail(
        {
          rows: allRows,
          totalRows: this._listTotal,
          hasMoreRows: Boolean(this._listNextCursor),
          loadingMoreRows: this._loadingMoreRows,
          counts: this._counts,
          claims: allClaims,
          totalClaims: this._claimsTotal,
          hasMoreClaims: Boolean(this._claimsNextCursor),
          loadingMoreClaims: this._loadingMoreClaims,
          groupMode: this._groupMode,
          facet: this._facet,
          kind: this._kind,
          query: this._query,
          selectedKey: this._selectedKey,
          loading: this._listLoading,
          error: this._listError,
        },
        {
          onGroupChange: (mode) => this._recordShared(SESSION_GROUP_FIELD, mode, 'push'),
          onFacetChange: (facet) => {
            this._applyFilter(chooseWorkbenchFacet(facet, this._kind));
          },
          onKindChange: (kind) => {
            this._applyFilter(chooseWorkbenchKind(this._facet, kind));
          },
          onQueryInput: (query) => this._handleQueryInput(query),
          onSelectRow: (key) => this._selectRow(key),
          onLoadMoreRows: () => this._loadMoreRows(),
          onLoadMoreClaims: () => this._loadMoreClaims(),
          onSwitchClassic: () => this._switchToClassic(),
        },
      )}
      ${renderWorkbenchInspector({
        host: this,
        record: selectedRecord,
        detail: this._detailRecord?.key === this._selectedKey ? this._detail : null,
        activePane: this._activePane,
        loading: this._detailLoading,
        actable: this.detailQuery.actable,
        error: this._detailError,
        onSelectPane: (pane) => {
          this._activePane = pane;
        },
        onSelectRow: (key) => this._selectRow(key),
      })}
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'sessions-workbench': SessionsWorkbench;
  }
}
