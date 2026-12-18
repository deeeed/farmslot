// ADR-080 Part A: Lazy `#sessions` master-detail workbench component.
import { html, LitElement, type PropertyValues } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  DEFAULT_SESSION_GROUP,
  Methods,
  type RuntimeCapabilityClaimEntry,
  type RuntimeCapabilityClaimsResult,
  SESSION_GROUP_FIELD,
  SESSION_SEARCH_FIELD,
  type SessionGroupMode,
  WORKBENCH_FACET_FIELD,
  WORKBENCH_KIND_FIELD,
  WORKBENCH_PANE_FIELD,
  WORKBENCH_SEL_FIELD,
  type WorkbenchEntityDetail,
  type WorkbenchFacet,
  type WorkbenchFacetCounts,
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
import { resolveActiveInspectorPane } from './workbench-tree-model.js';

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
  @state() private _counts: WorkbenchFacetCounts = EMPTY_COUNTS;
  @state() private _claims: RuntimeCapabilityClaimEntry[] = [];
  @state() private _detail: WorkbenchEntityDetail | null = null;
  @state() private _detailRecord: WorkbenchRecord | null = null;
  @state() private _listError = '';
  @state() private _detailError = '';
  @state() private _listLoading = false;
  @state() private _detailLoading = false;

  private _searchTimer?: ReturnType<typeof setTimeout>;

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
    if (!data) return;
    if (data.stale) {
      // Revision moved under a cursor: restart cleanly from the top.
      this._syncListQuery();
      return;
    }
    this._rows = data.rows;
    this._counts = data.counts;
  });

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
      if (state.data) {
        this._claims = state.data.claims;
      }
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

  private _syncListQuery(): void {
    const params: WorkbenchListParams = {
      ...(this._facet !== 'all' ? { facet: this._facet } : {}),
      ...(this._kind !== 'all' ? { kind: this._kind } : {}),
      ...(this._debouncedQuery.trim() ? { query: this._debouncedQuery.trim() } : {}),
      limit: 100,
    };
    this.listQuery.setQuery(resourceQuery<WorkbenchListResult>(Methods.WORKBENCH_LIST, params));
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

  private _handleQueryInput(next: string): void {
    this._query = next;
    browserViewState.set(SESSION_SEARCH_FIELD, next, 'replace');
    clearTimeout(this._searchTimer);
    this._searchTimer = setTimeout(() => {
      this._debouncedQuery = next;
    }, SEARCH_DEBOUNCE_MS);
  }

  private _selectRow(key: WorkbenchRowKey): void {
    this._selectedKey = key;
    const match = this._rows.find((row) => row.key === key);
    if (match) {
      const resolved = resolveActiveInspectorPane(match, this._activePane);
      if (resolved !== this._activePane) this._activePane = resolved;
    }
  }

  override render() {
    const selectedRecord =
      this._detailRecord && this._detailRecord.key === this._selectedKey
        ? this._detailRecord
        : (this._rows.find((row) => row.key === this._selectedKey) ?? null);

    return html`<div class="wb-shell" data-testid="sessions-workbench">
      ${renderWorkbenchRail(
        {
          rows: this._rows,
          counts: this._counts,
          claims: this._claims,
          groupMode: this._groupMode,
          facet: this._facet,
          kind: this._kind,
          query: this._query,
          selectedKey: this._selectedKey,
          loading: this._listLoading,
          error: this._listError,
        },
        {
          onGroupChange: (mode) => {
            this._groupMode = mode;
          },
          onFacetChange: (facet) => {
            this._facet = facet;
          },
          onKindChange: (kind) => {
            this._kind = kind;
          },
          onQueryInput: (query) => this._handleQueryInput(query),
          onSelectRow: (key) => this._selectRow(key),
          onSwitchClassic: () => {
            writeSessionsWorkbenchEnabled(false);
          },
        },
      )}
      ${renderWorkbenchInspector({
        record: selectedRecord,
        detail: this._detailRecord?.key === this._selectedKey ? this._detail : null,
        activePane: this._activePane,
        loading: this._detailLoading,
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
