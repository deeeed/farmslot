// ADR-080 Part A: Lazy `#sessions` master-detail workbench component.
import { html, LitElement, type PropertyValues } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  chooseWorkbenchFacet,
  chooseWorkbenchKind,
  DEFAULT_SESSION_GROUP,
  Methods,
  resolveActiveInspectorPane,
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

import { focusVisibleInput } from '../../utils/keyboard-focus.js';
import { writeSessionsWorkbenchEnabled } from '../../utils/ui-preferences-storage.js';
import { browserViewState, viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import { fastTooltipStyles } from '../shared/fast-tooltip-styles.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { WorkbenchClaims } from './workbench-claims.js';
import { renderWorkbenchInspector } from './workbench-inspector.js';
import { WorkbenchKeyboard, type WorkbenchKeyboardHost } from './workbench-keyboard.js';
import { renderWorkbenchRail, shownWorkbenchRows } from './workbench-rail.js';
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
/** Holding a key down steps past rows faster than their details are worth reading. */
const STEP_DETAIL_DELAY_MS = 120;

@customElement('sessions-workbench')
export class SessionsWorkbench extends LitElement implements WorkbenchKeyboardHost {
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
  @state() private _detail: WorkbenchEntityDetail | null = null;
  @state() private _detailRecord: WorkbenchRecord | null = null;
  @state() private _listError = '';
  @state() private _detailError = '';
  @state() private _listLoading = false;
  @state() private _detailLoading = false;

  private _searchTimer?: ReturnType<typeof setTimeout>;
  private _detailTimer?: ReturnType<typeof setTimeout>;
  private _stepping = false;
  /** The search whose first match Enter asked to open, until its rows arrive. */
  private _openFirstOf?: string;
  private readonly _keyboard = new WorkbenchKeyboard(this);
  private _listRevision?: string;
  private _listedQuery = '';
  private _appliedListCursor?: string;

  static styles = [workbenchStyles, fastTooltipStyles];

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
    this._openFirstWhenListed();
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

  private readonly _claims = new WorkbenchClaims(this);

  override connectedCallback(): void {
    super.connectedCallback();
    this._debouncedQuery = this._query;
    this._syncListQuery();
    this._syncDetailQuery();
    this._claims.load();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    clearTimeout(this._searchTimer);
    this._searchTimer = undefined;
    clearTimeout(this._detailTimer);
    this._openFirstOf = undefined;
  }

  protected override updated(changed: PropertyValues): void {
    if (changed.has('_facet') || changed.has('_kind') || changed.has('_debouncedQuery')) {
      this._syncListQuery();
    }
    if (changed.has('_selectedKey')) {
      clearTimeout(this._detailTimer);
      if (this._stepping) {
        this._detailTimer = setTimeout(() => this._syncDetailQuery(), STEP_DETAIL_DELAY_MS);
      } else this._syncDetailQuery();
      this._stepping = false;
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
    this._listedQuery = this._debouncedQuery;
    this._extraRows = [];
    this._listNextCursor = undefined;
    this._pendingListCursor = undefined;
    this._appliedListCursor = undefined;
    this.listMoreQuery.setQuery(undefined);
    this.listQuery.setQuery(
      resourceQuery<WorkbenchListResult>(Methods.WORKBENCH_LIST, this._baseListParams()),
    );
    this._openFirstWhenListed();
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
    this._openFirstOf = undefined;
    this._query = next;
    this._recordShared(SESSION_SEARCH_FIELD, next, 'replace');
    clearTimeout(this._searchTimer);
    this._searchTimer = setTimeout(() => {
      this._debouncedQuery = next;
    }, SEARCH_DEBOUNCE_MS);
  }

  private _openFirstMatch(): void {
    clearTimeout(this._searchTimer);
    this._openFirstOf = this._query;
    this._debouncedQuery = this._query;
    this._openFirstWhenListed();
  }

  /** Only rows listed for that exact search count, never the ones it is replacing. */
  private _openFirstWhenListed(): void {
    if (this._openFirstOf === undefined || this._openFirstOf !== this._listedQuery) return;
    if (this.listQuery.state.status !== 'ready') return;
    this._openFirstOf = undefined;
    const [first] = this.shownRows();
    if (!first) return;
    this.stepToRow(first.key);
    this._keyboard.openSelected();
  }

  shownRows(): readonly WorkbenchRecord[] {
    return shownWorkbenchRows(this._allRows(), this._groupMode);
  }

  selectedRecord(): WorkbenchRecord | null {
    if (this._detailRecord?.key === this._selectedKey) return this._detailRecord;
    return this._allRows().find((row) => row.key === this._selectedKey) ?? null;
  }

  stepToRow(key: WorkbenchRowKey): void {
    if (key === this._selectedKey) return;
    this._stepping = true;
    this._selectRow(key);
    browserViewState.update((values) => {
      values.set(WORKBENCH_SEL_FIELD, this._selectedKey);
      values.set(WORKBENCH_PANE_FIELD, this._activePane);
    }, 'replace');
  }

  selectPane(pane: WorkbenchInspectorPane): void {
    this._activePane = pane;
  }

  reportOpenError(message: string): void {
    this._listError = message;
  }

  /** Focuses an input on screen, the Co-Pilot drawer's first, or opens the selected session's. */
  focusPrimaryInput(): boolean {
    return focusVisibleInput() || this._keyboard.openSelected();
  }

  focusSearch(): boolean {
    return this._keyboard.focusSearch();
  }

  focusRail(): void {
    this._keyboard.focusRail();
  }

  private _allRows(): WorkbenchRecord[] {
    return this._extraRows.length > 0 ? [...this._rows, ...this._extraRows] : this._rows;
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
    const selectedRecord = this.selectedRecord();
    const detailShown = this._detailRecord?.key === this._selectedKey;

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
          claims: this._claims.all(),
          totalClaims: this._claims.total,
          hasMoreClaims: Boolean(this._claims.nextCursor),
          loadingMoreClaims: this._claims.loadingMore,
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
          onSearchKeyDown: (event) =>
            this._keyboard.onSearchKeyDown(event, () => this._openFirstMatch()),
          // Leaving the box also drops an Enter whose results have not arrived.
          onSearchBlur: () => {
            this._openFirstOf = undefined;
          },
          onSelectRow: (key) => this._selectRow(key),
          onLoadMoreRows: () => this._loadMoreRows(),
          onLoadMoreClaims: () => this._claims.loadMore(),
          onSwitchClassic: () => this._switchToClassic(),
        },
      )}
      ${renderWorkbenchInspector({
        host: this,
        record: selectedRecord,
        detail: detailShown ? this._detail : null,
        activePane: this._activePane,
        loading: this._detailLoading,
        actable: detailShown && this.detailQuery.actable,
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
