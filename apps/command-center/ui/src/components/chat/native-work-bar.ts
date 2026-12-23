import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type NativeSessionInfo,
  type NativeSessionObservableWork,
  nativeSessionObservableWorkView,
  WORK_PANEL_FIELD,
  type WorkPanelTab,
} from '@farmslot/protocol';
import {
  type NativeSessionAnalytics,
  workHeaderChip,
} from '@farmslot/protocol/native-session-models';

import { colors } from '../../styles/theme-tokens.js';
import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import { renderObservableWork } from '../shared/observable-work-strip.js';

let inspectorModule: Promise<unknown> | undefined;
/** The drawer loads on its first open, never at cold start. */
const loadInspector = () => (inspectorModule ??= import('./native-work-inspector.js'));

/** Set on the chat view while the drawer is open, so the conversation makes room for it. */
const OPEN_ATTRIBUTE = 'work-inspector-open';

export const nativeWorkInspectorHostStyles = css`
  :host([work-inspector-open]) {
    box-sizing: border-box;
    /* All of the drawer's width in a view that can spare it; a narrower one is covered.
       Important, because the page's own reset of every padding outranks a host rule. */
    padding-right: clamp(0px, (100% - 860px) * 999, 410px) !important;
  }
`;

/** What the chat view already has at hand for the drawer. */
export interface WorkInspectorSource {
  /** The live list row: a history page's copy of it does not move. */
  session: NativeSessionInfo;
  rollOver?: () => void;
}

/**
 * An open chat's unit: one line that opens the Work Inspector, or a small chip once the chat has
 * moved on from a finished unit. The open tab is the `workPanel`
 * view field, restored before first paint, so reload, Back/Forward and shared links keep it.
 */
@customElement('native-work-bar')
export class NativeWorkBar extends LitElement {
  @property({ attribute: false }) work?: NativeSessionObservableWork;
  @property({ attribute: false }) source?: WorkInspectorSource;
  @property({ attribute: false }) analytics?: NativeSessionAnalytics | null;
  @property() activeToolName?: string;

  @state() private panel: 'closed' | WorkPanelTab = 'closed';
  @state() private ready = false;
  private lastTab: WorkPanelTab = 'steps';
  private readonly viewState = new ViewStateBindings(this, [
    viewBinding(
      WORK_PANEL_FIELD,
      () => this.panel,
      (value) => {
        this.panel = value;
      },
    ),
  ]);

  /** Light DOM: the drawer is placed in the chat view, not in this line. */
  protected override createRenderRoot() {
    return this;
  }

  /** Kept from connection on: once removed, this element no longer has the view as its root. */
  private chatView?: Element;

  override connectedCallback(): void {
    super.connectedCallback();
    const root = this.getRootNode();
    this.chatView = root instanceof ShadowRoot ? root.host : undefined;
  }

  override disconnectedCallback(): void {
    this.chatView?.removeAttribute(OPEN_ATTRIBUTE);
    this.chatView = undefined;
    super.disconnectedCallback();
  }

  protected override willUpdate(): void {
    if (this.panel === 'closed') return;
    this.lastTab = this.panel;
    if (!this.ready) void this.load();
  }

  protected override updated(): void {
    this.chatView?.toggleAttribute(OPEN_ATTRIBUTE, this.panel !== 'closed' && this.ready);
  }

  private async load(): Promise<void> {
    await loadInspector();
    this.ready = true;
  }

  private close(): void {
    this.panel = 'closed';
    this.querySelector<HTMLElement>('[data-testid="work-inspector-toggle"]')?.focus();
  }

  override render() {
    const { work, source, panel } = this;
    if (!work || !source) return nothing;
    const open = panel !== 'closed';
    const { counts, accessibleLabel } = nativeSessionObservableWorkView(work);
    const chip = workHeaderChip(work, source.session);
    return html`<style>
        .work-bar {
          display: flex;
          align-items: flex-start;
          width: 100%;
          padding: 0;
          border: 0;
          background: none;
          color: inherit;
          font: inherit;
          text-align: start;
          cursor: pointer;
        }
        .work-bar:hover {
          background: rgb(127 127 160 / 10%);
        }
        .work-bar:focus-visible {
          outline: 2px solid #818cf8;
          outline-offset: -2px;
        }
        .work-bar observable-work-strip {
          flex: 1 1 auto;
          min-width: 0;
        }
        .work-bar.chip {
          display: inline-flex;
          width: auto;
          margin: 0 10px 3px;
          padding: 0 8px;
          border: 1px solid rgb(127 127 160 / 35%);
          border-radius: 999px;
          font-size: 11px;
          line-height: 18px;
          opacity: 0.8;
        }
        .work-bar.chip[data-tone='fail'] {
          color: ${unsafeCSS(colors.statusFail)};
        }
        .work-bar-label {
          flex: none;
          padding-right: 10px;
          color: #818cf8;
          font-size: 11px;
          line-height: 18px;
        }
      </style>
      <button
        type="button"
        class=${chip ? 'work-bar chip' : 'work-bar'}
        data-testid="work-inspector-toggle"
        data-tone=${chip ? chip.tone : nothing}
        title=${chip ? accessibleLabel : nothing}
        aria-expanded=${String(open)}
        aria-label=${`Work Inspector: ${accessibleLabel}`}
        @click=${() => {
          this.panel = open ? 'closed' : this.lastTab;
        }}
      >
        ${chip
          ? html`<span data-testid="work-chip">${chip.label}</span>`
          : html`${renderObservableWork(work, { bar: true })}
              <span class="work-bar-label" aria-hidden="true"
                >Work Inspector${counts ? ` ${counts}` : ''} ${open ? '▾' : '▸'}</span
              >`}
      </button>
      ${open && this.ready
        ? html`<native-work-inspector
            data-testid="work-inspector"
            .session=${source.session}
            .work=${work}
            .analytics=${this.analytics}
            .activeToolName=${this.activeToolName}
            .rollOver=${source.rollOver}
            .tab=${panel}
            @tab-change=${(event: CustomEvent<WorkPanelTab>) => {
              this.panel = event.detail;
            }}
            @close=${() => this.close()}
          ></native-work-inspector>`
        : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-work-bar': NativeWorkBar;
  }
}
