import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeLaunchChoice } from '@farmslot/review-dispatch';

import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';
import {
  handleSleekPickerKeydown,
  resolveInitialActiveIndex,
  type SleekPickerOption,
  trapModalTabKey,
} from '../shared/sleek-picker-model.js';

import {
  extractNativePickerNodes,
  filterWorkspaceChoices,
  formatWorkspaceTriggerSummary,
  groupWorkspaceChoices,
  looksLikeDirectoryPath,
  type NativeCatalogNode,
  type NativeUnavailableNode,
  resolveNativeNodeSelectionState,
  resolveWorkspaceEmptyState,
  suggestCustomFolderRoots,
  validateCustomFolderSelection,
} from './native-workspace-picker-model.js';

export interface NativeWorkspacePickDetail {
  key: string;
  kind: 'workspace' | 'custom';
  executionNodeId: string;
  cwd: string;
}

@customElement('native-workspace-picker')
export class NativeWorkspacePicker extends LitElement {
  @property({ attribute: false }) choices: NativeLaunchChoice[] = [];
  @property({ attribute: false }) catalogNodes: NativeCatalogNode[] = [];
  @property({ attribute: false }) unavailableNodes: NativeUnavailableNode[] = [];
  @property({ attribute: false }) sessions: Pick<NativeSessionInfo, 'cwd' | 'executionNodeId'>[] =
    [];
  @property() value = '';
  @property() executionNodeId = 'local';
  @property() cwd = '';
  @property({ type: Boolean }) customCwd = false;
  @property({ type: Boolean, reflect: true }) disabled = false;

  @state() private opened = false;
  @state() private tab: 'workspaces' | 'custom' = 'workspaces';
  @state() private query = '';
  @state() private nodeFilter = 'all';
  @state() private customNodeId = '';
  @state() private customPath = '';
  @state() private customError = '';
  @state() private activeIndex = -1;

  private readonly listboxId = `native-ws-list-${Math.random().toString(36).slice(2, 9)}`;

  private readonly onDocumentKeydown = (event: KeyboardEvent) => {
    if (!this.opened) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.closeModal(true);
      return;
    }
    if (event.key === 'Tab') {
      this.trapModalFocus(event);
    }
  };

  private trapModalFocus(event: KeyboardEvent): void {
    const modal = this.renderRoot.querySelector<HTMLElement>('.modal');
    const active =
      this.renderRoot instanceof ShadowRoot
        ? this.renderRoot.activeElement
        : document.activeElement;
    trapModalTabKey(modal, event, active);
  }

  static override styles = css`
    :host {
      display: block;
      min-width: 0;
      max-width: 100%;
      font-family: ${unsafeCSS(fonts.mono)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    * {
      box-sizing: border-box;
    }
    button,
    input {
      font: inherit;
      color: inherit;
    }
    .trigger {
      width: 100%;
      min-width: 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 12px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #30304d;
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      text-align: left;
      cursor: pointer;
      transition:
        border-color 0.14s ease,
        background 0.14s ease;
    }
    .trigger:hover:not(:disabled) {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCard)};
    }
    .trigger:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 2px;
      border-color: ${unsafeCSS(colors.accent)};
    }
    .trigger:disabled {
      opacity: 0.48;
      cursor: not-allowed;
    }
    .trigger-body {
      min-width: 0;
      flex: 1;
      display: grid;
      gap: 2px;
    }
    .trigger-title {
      font-size: 12px;
      font-weight: 600;
      color: ${unsafeCSS(colors.textPrimary)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .trigger-title.placeholder {
      color: ${unsafeCSS(colors.textSecondary)};
      font-weight: 400;
    }
    .trigger-subtitle {
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .trigger-right {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .chevron {
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 11px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 1px 7px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 600;
      border: 1px solid #35355a;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      white-space: nowrap;
    }
    .badge--accent {
      border-color: rgba(99, 102, 241, 0.5);
      background: rgba(99, 102, 241, 0.2);
      color: ${unsafeCSS(colors.accentHover)};
    }
    .badge--warn {
      border-color: rgba(245, 158, 11, 0.48);
      background: rgba(245, 158, 11, 0.14);
      color: ${unsafeCSS(colors.lifecycleBusy)};
    }
    .badge--fail {
      border-color: rgba(255, 68, 68, 0.48);
      background: rgba(255, 68, 68, 0.14);
      color: ${unsafeCSS(colors.statusFail)};
    }
    .backdrop {
      position: fixed;
      inset: 0;
      z-index: 1100;
      background: rgba(5, 5, 11, 0.78);
      backdrop-filter: blur(4px);
      display: grid;
      place-items: center;
      padding: 16px;
    }
    .modal {
      width: min(620px, 100%);
      max-height: min(82vh, 680px);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid #36365c;
      border-radius: ${unsafeCSS(radii.lg)};
      box-shadow: ${unsafeCSS(shadows.elevated)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .modal-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 16px 12px;
      border-bottom: 1px solid #24243e;
    }
    .modal-heading {
      display: grid;
      gap: 3px;
      min-width: 0;
    }
    .modal-title {
      margin: 0;
      font-size: ${unsafeCSS(fonts.sizeMd)};
      font-weight: 700;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .modal-desc {
      margin: 0;
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .close-btn {
      flex: none;
      width: 28px;
      height: 28px;
      display: inline-grid;
      place-items: center;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #2d2d4a;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      cursor: pointer;
      padding: 0;
    }
    .close-btn:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .tabs {
      display: flex;
      gap: 6px;
      padding: 10px 16px;
      border-bottom: 1px solid #24243e;
      background: rgba(10, 10, 18, 0.5);
    }
    .tab {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #2d2d4a;
      background: transparent;
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition:
        border-color 0.12s ease,
        background 0.12s ease,
        color 0.12s ease;
    }
    .tab:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: ${unsafeCSS(colors.accent)};
    }
    .tab[aria-selected='true'] {
      border-color: ${unsafeCSS(colors.accent)};
      background: rgba(99, 102, 241, 0.22);
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .tab-count {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.06);
      color: ${unsafeCSS(colors.textSecondary)};
      font-variant-numeric: tabular-nums;
    }
    .tab[aria-selected='true'] .tab-count {
      color: ${unsafeCSS(colors.accentHover)};
      background: rgba(99, 102, 241, 0.22);
    }
    .toolbar {
      display: grid;
      gap: 10px;
      padding: 12px 16px;
      border-bottom: 1px solid #24243e;
    }
    .search-wrap {
      position: relative;
      display: flex;
      align-items: center;
    }
    .input {
      width: 100%;
      padding: 9px 11px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #323252;
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-size: 12px;
      outline: none;
    }
    .search-wrap .input {
      padding-right: 30px;
    }
    .input::placeholder {
      color: ${unsafeCSS(colors.textSecondary)};
      opacity: 0.72;
    }
    .input:focus {
      border-color: ${unsafeCSS(colors.accent)};
      box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.24);
    }
    .clear-btn {
      position: absolute;
      right: 6px;
      border: 0;
      background: transparent;
      color: ${unsafeCSS(colors.textSecondary)};
      cursor: pointer;
      padding: 2px 6px;
    }
    .clear-btn:hover {
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .pills {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid #323252;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      transition:
        border-color 0.12s ease,
        background 0.12s ease,
        color 0.12s ease;
    }
    .pill:hover:not(:disabled) {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: ${unsafeCSS(colors.accent)};
    }
    .pill[aria-pressed='true'] {
      border-color: ${unsafeCSS(colors.accent)};
      background: rgba(99, 102, 241, 0.22);
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .pill:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .pill-count {
      font-size: 10px;
      color: ${unsafeCSS(colors.textSecondary)};
      font-variant-numeric: tabular-nums;
    }
    .pill[aria-pressed='true'] .pill-count {
      color: ${unsafeCSS(colors.accentHover)};
    }
    .pill--unavailable {
      border-color: rgba(245, 158, 11, 0.38);
      background: rgba(245, 158, 11, 0.08);
      color: ${unsafeCSS(colors.textSecondary)};
      opacity: 0.82;
    }
    .pill--unavailable:hover:not(:disabled) {
      opacity: 1;
      border-color: rgba(245, 158, 11, 0.72);
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .pill--unavailable[aria-pressed='true'] {
      opacity: 1;
      border-color: rgba(245, 158, 11, 0.85);
      background: rgba(245, 158, 11, 0.18);
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .pill--unavailable[aria-pressed='true'] .pill-count {
      color: ${unsafeCSS(colors.lifecycleBusy)};
    }
    .pill-warn-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: ${unsafeCSS(colors.lifecycleBusy)};
      flex: none;
    }
    .pill-count--warn {
      color: ${unsafeCSS(colors.lifecycleBusy)};
    }
    .listbox {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 8px 10px 12px;
      display: grid;
      gap: 4px;
      align-content: start;
      outline: none;
    }
    .group-label {
      padding: 8px 10px 4px;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .option {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 11px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid transparent;
      background: transparent;
      color: ${unsafeCSS(colors.textPrimary)};
      text-align: left;
      cursor: pointer;
    }
    .option:hover:not(:disabled),
    .option[data-active='true']:not(:disabled) {
      background: ${unsafeCSS(colors.bgCardHover)};
      border-color: rgba(129, 140, 248, 0.45);
    }
    .option[aria-selected='true'] {
      background: rgba(99, 102, 241, 0.18);
      border-color: rgba(99, 102, 241, 0.55);
    }
    .option:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .option-body {
      min-width: 0;
      flex: 1;
      display: grid;
      gap: 2px;
    }
    .option-label {
      font-size: 12px;
      font-weight: 600;
      color: ${unsafeCSS(colors.textPrimary)};
      overflow-wrap: anywhere;
    }
    .option-path {
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
      overflow-wrap: anywhere;
    }
    .option-meta {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .check {
      width: 16px;
      text-align: center;
      font-size: 13px;
      font-weight: 700;
      color: ${unsafeCSS(colors.accentHover)};
    }
    .direct-path-cta {
      margin: 6px 4px;
      padding: 10px 12px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px dashed ${unsafeCSS(colors.accent)};
      background: rgba(99, 102, 241, 0.12);
      color: ${unsafeCSS(colors.textPrimary)};
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      cursor: pointer;
      text-align: left;
      width: calc(100% - 8px);
    }
    .direct-path-cta:hover {
      background: rgba(99, 102, 241, 0.22);
    }
    .empty {
      padding: ${unsafeCSS(spacing.xxl)} ${unsafeCSS(spacing.lg)};
      text-align: center;
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 12px;
      display: grid;
      gap: 10px;
      justify-items: center;
    }
    .empty--unavailable {
      margin: 8px 4px;
      padding: ${unsafeCSS(spacing.lg)};
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid rgba(245, 158, 11, 0.36);
      background: rgba(245, 158, 11, 0.08);
      color: ${unsafeCSS(colors.textPrimary)};
      text-align: left;
      justify-items: start;
      gap: 6px;
    }
    .empty-unavailable-message {
      font-size: 12px;
      line-height: 1.45;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .empty-unavailable-list {
      margin: 4px 0 0;
      padding-left: 16px;
      display: grid;
      gap: 4px;
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .custom-body {
      padding: 16px;
      display: grid;
      gap: 14px;
      overflow-y: auto;
    }
    .field {
      display: grid;
      gap: 6px;
    }
    .field-label {
      font-size: 11px;
      font-weight: 600;
      color: ${unsafeCSS(colors.textSecondary)};
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .roots-section {
      display: grid;
      gap: 8px;
    }
    .root-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .root-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #323252;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-size: 11px;
      cursor: pointer;
      max-width: 100%;
    }
    .root-chip:hover {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .root-chip-kind {
      font-size: 10px;
      color: ${unsafeCSS(colors.accentHover)};
      text-transform: uppercase;
      font-weight: 700;
    }
    .root-chip-path {
      color: ${unsafeCSS(colors.textSecondary)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 240px;
    }
    .error-banner {
      padding: 8px 10px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid rgba(255, 68, 68, 0.45);
      background: rgba(255, 68, 68, 0.1);
      color: ${unsafeCSS(colors.statusFail)};
      font-size: 12px;
    }
    .footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 16px;
      border-top: 1px solid #24243e;
      background: rgba(10, 10, 18, 0.4);
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .footer-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .btn {
      padding: 6px 12px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #343456;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn:hover:not(:disabled) {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .btn--primary {
      border-color: ${unsafeCSS(colors.accent)};
      background: rgba(99, 102, 241, 0.26);
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .btn--primary:hover:not(:disabled) {
      background: rgba(99, 102, 241, 0.4);
    }
    .btn--link {
      border-color: rgba(99, 102, 241, 0.42);
      background: rgba(99, 102, 241, 0.12);
      color: ${unsafeCSS(colors.accentHover)};
    }
    .btn--link:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: ${unsafeCSS(colors.accent)};
      background: rgba(99, 102, 241, 0.24);
    }
  `;

  override connectedCallback(): void {
    super.connectedCallback();
    if (typeof document !== 'undefined') {
      document.addEventListener('keydown', this.onDocumentKeydown);
    }
  }

  override disconnectedCallback(): void {
    if (typeof document !== 'undefined') {
      document.removeEventListener('keydown', this.onDocumentKeydown);
    }
    super.disconnectedCallback();
  }

  private get nodeState() {
    // Preserve an explicitly bound `local` custom-folder route so editing/confirming never
    // silently switches execution identity or clears the active profile.
    const preserveNodeId =
      this.customCwd && this.executionNodeId === 'local'
        ? 'local'
        : this.customNodeId === 'local'
          ? 'local'
          : undefined;
    const nodes = extractNativePickerNodes(this.choices, this.catalogNodes, this.unavailableNodes, {
      preserveNodeId,
    });
    return resolveNativeNodeSelectionState(nodes, {
      requestedNodeFilter: this.nodeFilter,
      requestedCustomNodeId: this.customNodeId,
      currentExecutionNodeId: this.executionNodeId,
    });
  }

  private get visibleWorkspaces(): NativeLaunchChoice[] {
    return filterWorkspaceChoices(this.choices, this.nodeState, this.query);
  }

  public async openModal(initialTab?: 'workspaces' | 'custom'): Promise<void> {
    if (this.disabled) return;
    this.query = '';
    this.customError = '';
    this.customNodeId = '';
    const state = this.nodeState;
    this.nodeFilter = state.showNodePills ? 'all' : (state.autoSelectedNodeId ?? 'all');
    this.tab = initialTab ?? (this.customCwd ? 'custom' : 'workspaces');
    if (this.tab === 'custom') {
      // Bind custom-folder drafts to their chosen node so an offline transition never reassigns them.
      this.customNodeId = this.customCwd ? this.executionNodeId : state.customTargetNodeId;
      const customNode = state.nodes.find((node) => node.id === this.customNodeId);
      this.customPath =
        this.customCwd && this.executionNodeId === this.customNodeId && this.cwd
          ? this.cwd
          : (customNode?.homeDirectory ?? '');
    } else {
      this.customPath = '';
    }
    this.opened = true;
    const workspaceOptions = this.toPickerOptions(this.visibleWorkspaces);
    this.activeIndex = resolveInitialActiveIndex(workspaceOptions, this.value);
    await this.updateComplete;
    this.focusActiveTabInput();
    if (this.tab === 'workspaces') {
      this.scrollActiveWorkspaceIntoView();
    }
  }

  public closeModal(restoreFocus = true): void {
    if (!this.opened) return;
    this.opened = false;
    this.query = '';
    this.customError = '';
    this.customNodeId = '';
    if (restoreFocus) {
      this.renderRoot.querySelector<HTMLButtonElement>('.trigger')?.focus();
    }
  }

  private scrollActiveWorkspaceIntoView(): void {
    if (this.activeIndex < 0) return;
    const activeEl = this.renderRoot.querySelector<HTMLElement>(
      `[data-workspace-index="${this.activeIndex}"]`,
    );
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }

  private focusActiveTabInput(): void {
    if (this.tab === 'custom') {
      const input = this.renderRoot.querySelector<HTMLInputElement>(
        '[data-testid="native-modal-custom-cwd"]',
      );
      input?.focus();
      input?.select?.();
    } else {
      this.renderRoot.querySelector<HTMLInputElement>('.search-input')?.focus();
    }
  }

  private isChoiceUnavailable(
    choice: NativeLaunchChoice,
    nodeById = new Map(this.nodeState.nodes.map((node) => [node.id, node])),
  ): boolean {
    if (choice.unavailableReason) return true;
    const node = nodeById.get(choice.executionNodeId);
    return Boolean(node && !node.available);
  }

  private toPickerOptions(workspaces: readonly NativeLaunchChoice[]): SleekPickerOption[] {
    const nodeById = new Map(this.nodeState.nodes.map((node) => [node.id, node]));
    return workspaces.map((choice) => ({
      value: choice.key,
      label: choice.label,
      subtitle: choice.cwd,
      disabled: this.isChoiceUnavailable(choice, nodeById),
    }));
  }

  private emitSelection(detail: NativeWorkspacePickDetail): void {
    this.value = detail.key;
    this.closeModal(true);
    this.dispatchEvent(
      new CustomEvent<NativeWorkspacePickDetail>('change', {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
  }

  private pickWorkspace(choice: NativeLaunchChoice): void {
    if (this.isChoiceUnavailable(choice) || this.disabled) return;
    this.emitSelection({
      key: choice.key,
      kind: 'workspace',
      executionNodeId: choice.executionNodeId,
      cwd: choice.cwd,
    });
  }

  private confirmCustomFolder(overridePath?: string): void {
    const state = this.nodeState;
    const targetNodeId = state.customTargetNodeId;
    const pathToUse = overridePath ?? this.customPath;
    const result = validateCustomFolderSelection(pathToUse, targetNodeId, state.nodes);
    if (!result.ok) {
      this.customError = result.error ?? 'Invalid custom folder.';
      return;
    }
    this.customError = '';
    this.emitSelection({
      key: result.key,
      kind: 'custom',
      executionNodeId: result.executionNodeId,
      cwd: result.cwd,
    });
  }

  private switchTab(next: 'workspaces' | 'custom', prefillPath?: string): void {
    this.tab = next;
    this.customError = '';
    if (next === 'custom') {
      const previousNodeId = this.customNodeId;
      const state = this.nodeState;
      this.customNodeId = state.customTargetNodeId;
      const targetNode = state.nodes.find((node) => node.id === this.customNodeId);
      if (prefillPath) {
        this.customPath = prefillPath.trim();
      } else if (!this.customPath || (previousNodeId && previousNodeId !== this.customNodeId)) {
        this.customPath = targetNode?.homeDirectory ?? '';
      }
    }
    void this.updateComplete.then(() => this.focusActiveTabInput());
  }

  private selectCustomNode(nodeId: string): void {
    const state = this.nodeState;
    const previousNode = state.nodes.find((node) => node.id === this.customNodeId);
    const nextNode = state.nodes.find((node) => node.id === nodeId);
    if (!nextNode || !nextNode.available || !nextNode.customAllowed) return;
    this.customNodeId = nodeId;
    this.customError = '';
    if (!this.customPath || this.customPath === previousNode?.homeDirectory) {
      this.customPath = nextNode.homeDirectory;
    }
  }

  private onWorkspaceKeydown(event: KeyboardEvent): void {
    const target = event.target as {
      hasAttribute?: (name: string) => boolean;
      closest?: (selector: string) => unknown;
    } | null;
    if (
      event.key === 'Enter' &&
      (target?.hasAttribute?.('data-no-listbox-enter') ||
        Boolean(target?.closest?.('[data-no-listbox-enter]')))
    ) {
      return;
    }
    const workspaces = this.visibleWorkspaces;
    const options = this.toPickerOptions(workspaces);
    const result = handleSleekPickerKeydown(options, this.activeIndex, event.key);
    if (!result.handled) return;
    event.preventDefault();
    event.stopPropagation();
    this.activeIndex = result.activeIndex;
    if (result.selectedOption) {
      const matched = workspaces.find((choice) => choice.key === result.selectedOption?.value);
      if (matched) this.pickWorkspace(matched);
      return;
    }
    if (result.close) {
      this.closeModal(true);
      return;
    }
    void this.updateComplete.then(() => this.scrollActiveWorkspaceIntoView());
  }

  private renderBadge(label?: string, tone?: 'default' | 'accent' | 'warn' | 'fail') {
    if (!label) return nothing;
    const toneClass = tone && tone !== 'default' ? `badge--${tone}` : '';
    return html`<span class="badge ${toneClass}">${label}</span>`;
  }

  override render() {
    const state = this.nodeState;
    const summary = formatWorkspaceTriggerSummary(this.choices, state, {
      value: this.value,
      executionNodeId: this.executionNodeId,
      cwd: this.cwd,
      customCwd: this.customCwd,
    });
    const totalWorkspaceCount = state.nodes.reduce((sum, node) => sum + node.workspaceCount, 0);
    const visibleWorkspaces = this.opened ? this.visibleWorkspaces : [];
    const groupedWorkspaces = this.opened ? groupWorkspaceChoices(visibleWorkspaces) : [];
    const indexByKey = new Map(visibleWorkspaces.map((choice, index) => [choice.key, index]));
    const nodeById = new Map(state.nodes.map((node) => [node.id, node]));
    const customTargetNode = nodeById.get(state.customTargetNodeId);
    const customRoots =
      this.opened && this.tab === 'custom'
        ? suggestCustomFolderRoots(
            this.choices,
            state.nodes,
            this.sessions,
            state.customTargetNodeId,
          )
        : [];
    const customUnavailableNotice =
      customTargetNode?.customUnavailableReason ??
      (!customTargetNode && state.customTargetNodeId
        ? `${state.customTargetNodeId} is no longer available. Choose another node.`
        : '');
    const selectedFilterNode =
      state.effectiveNodeFilter !== 'all'
        ? state.nodes.find((node) => node.id === state.effectiveNodeFilter)
        : undefined;
    const emptyState =
      this.opened && this.tab === 'workspaces' ? resolveWorkspaceEmptyState(state) : null;
    const showDirectPathAction =
      this.tab === 'workspaces' &&
      looksLikeDirectoryPath(this.query) &&
      (!selectedFilterNode || selectedFilterNode.available) &&
      Boolean(customTargetNode?.available && customTargetNode?.customAllowed);

    return html`
      <button
        type="button"
        class="trigger"
        data-testid="native-workspace-trigger"
        aria-haspopup="dialog"
        aria-expanded=${String(this.opened)}
        ?disabled=${this.disabled}
        @click=${() => void this.openModal()}
      >
        <span class="trigger-body">
          <span class="trigger-title ${summary.isPlaceholder ? 'placeholder' : ''}"
            >${summary.title}</span
          >
          <span class="trigger-subtitle">${summary.subtitle}</span>
        </span>
        <span class="trigger-right">
          ${this.renderBadge(summary.badge, summary.badgeTone)}
          <span class="chevron" aria-hidden="true">${this.opened ? '▴' : '▾'}</span>
        </span>
      </button>

      ${this.opened
        ? html`<div
            class="backdrop"
            data-testid="native-workspace-modal-backdrop"
            @click=${(event: Event) => {
              if (event.target === event.currentTarget) this.closeModal(true);
            }}
          >
            <section
              class="modal"
              role="dialog"
              aria-modal="true"
              aria-label="Choose workspace or folder"
              @keydown=${(event: KeyboardEvent) => {
                if (event.key === 'Tab') this.trapModalFocus(event);
              }}
            >
              <div class="modal-header">
                <div class="modal-heading">
                  <h3 class="modal-title">Choose workspace or folder</h3>
                  <p class="modal-desc">
                    ${state.showNodePills
                      ? `Filter across ${state.availableNodes.length} connected nodes or launch in any folder.`
                      : state.autoSelectedNodeId
                        ? `Pick a workspace or any folder on ${customTargetNode?.label ?? state.autoSelectedNodeId}.`
                        : 'Choose where to run this chat session.'}
                  </p>
                </div>
                <button
                  type="button"
                  class="close-btn"
                  aria-label="Close"
                  @click=${() => this.closeModal(true)}
                >
                  ✕
                </button>
              </div>

              <div class="tabs" role="tablist" aria-label="Target type">
                <button
                  type="button"
                  role="tab"
                  class="tab"
                  data-testid="native-tab-workspaces"
                  aria-selected=${String(this.tab === 'workspaces')}
                  @click=${() => this.switchTab('workspaces')}
                >
                  <span>Workspaces</span>
                  <span class="tab-count">${totalWorkspaceCount}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  class="tab"
                  data-testid="native-tab-custom"
                  aria-selected=${String(this.tab === 'custom')}
                  @click=${() => this.switchTab('custom')}
                >
                  <span>Custom folder</span>
                  <span class="tab-count">Any path</span>
                </button>
              </div>

              ${this.tab === 'workspaces'
                ? html`
                    <div class="toolbar">
                      <div class="search-wrap">
                        <input
                          class="input search-input"
                          type="text"
                          data-testid="native-workspace-search"
                          aria-label="Search workspaces or enter a folder path"
                          placeholder="Search workspaces, slots, or type a /path…"
                          .value=${this.query}
                          @input=${(event: Event) => {
                            event.stopPropagation();
                            this.query = (event.target as HTMLInputElement).value;
                            this.activeIndex = resolveInitialActiveIndex(
                              this.toPickerOptions(this.visibleWorkspaces),
                              this.value,
                            );
                          }}
                          @keydown=${(event: KeyboardEvent) => this.onWorkspaceKeydown(event)}
                        />
                        ${this.query
                          ? html`<button
                              type="button"
                              class="clear-btn"
                              aria-label="Clear search"
                              @click=${() => {
                                this.query = '';
                                this.activeIndex = resolveInitialActiveIndex(
                                  this.toPickerOptions(this.visibleWorkspaces),
                                  this.value,
                                );
                                this.renderRoot
                                  .querySelector<HTMLInputElement>('.search-input')
                                  ?.focus();
                              }}
                            >
                              ✕
                            </button>`
                          : nothing}
                      </div>
                      ${state.showNodePills
                        ? html`<div
                            class="pills"
                            role="group"
                            aria-label="Filter workspaces by node"
                            data-testid="native-node-filter-pills"
                          >
                            ${state.filterPills.map((pill) => {
                              const isUnavailableNode = pill.id !== 'all' && !pill.available;
                              const tooltip = pill.unavailableReason ?? '';
                              return html`
                                <button
                                  type="button"
                                  class="pill ${isUnavailableNode ? 'pill--unavailable' : ''}"
                                  data-node-pill=${pill.id}
                                  data-node-available=${String(pill.available)}
                                  aria-pressed=${String(state.effectiveNodeFilter === pill.id)}
                                  title=${tooltip || nothing}
                                  @click=${() => {
                                    this.nodeFilter = pill.id;
                                    this.activeIndex = resolveInitialActiveIndex(
                                      this.toPickerOptions(this.visibleWorkspaces),
                                      this.value,
                                    );
                                  }}
                                >
                                  ${isUnavailableNode
                                    ? html`<span class="pill-warn-dot" aria-hidden="true"></span>`
                                    : nothing}
                                  <span>${pill.label}</span>
                                  <span
                                    class="pill-count ${isUnavailableNode
                                      ? 'pill-count--warn'
                                      : ''}"
                                    >${isUnavailableNode ? 'unavailable' : pill.count}</span
                                  >
                                </button>
                              `;
                            })}
                          </div>`
                        : nothing}
                    </div>

                    <div
                      id=${this.listboxId}
                      class="listbox"
                      role="listbox"
                      aria-label="Workspaces"
                      @keydown=${(event: KeyboardEvent) => this.onWorkspaceKeydown(event)}
                    >
                      ${showDirectPathAction
                        ? html`<button
                            type="button"
                            class="direct-path-cta"
                            data-testid="native-direct-custom-path"
                            data-no-listbox-enter
                            @click=${() => this.confirmCustomFolder(this.query)}
                          >
                            <span>
                              Use custom folder <strong>${this.query.trim()}</strong>
                              ${state.showNodePills && customTargetNode
                                ? ` on ${customTargetNode.label}`
                                : ''}
                            </span>
                            <span class="badge badge--accent">Enter path</span>
                          </button>`
                        : nothing}
                      ${visibleWorkspaces.length === 0
                        ? emptyState?.kind === 'node-unavailable' ||
                          emptyState?.kind === 'all-nodes-unavailable'
                          ? html`<div
                              class="empty empty--unavailable"
                              role="status"
                              data-testid="native-node-unavailable-empty"
                            >
                              <span class="badge badge--warn">Unavailable</span>
                              <span class="empty-unavailable-message">${emptyState.message}</span>
                              ${emptyState.nodeReasons?.length
                                ? html`<ul class="empty-unavailable-list">
                                    ${emptyState.nodeReasons.map(
                                      (entry) =>
                                        html`<li>
                                          <strong>${entry.label}:</strong> ${entry.reason}
                                        </li>`,
                                    )}
                                  </ul>`
                                : nothing}
                            </div>`
                          : html`<div class="empty">
                              <span>${emptyState?.message ?? 'No matching workspaces found.'}</span>
                              ${emptyState?.showCustomFolderAction
                                ? html`<button
                                    type="button"
                                    class="btn btn--link"
                                    data-no-listbox-enter
                                    @click=${() =>
                                      this.switchTab(
                                        'custom',
                                        looksLikeDirectoryPath(this.query) ? this.query : undefined,
                                      )}
                                  >
                                    Use any custom folder instead →
                                  </button>`
                                : nothing}
                            </div>`
                        : html`${emptyState?.kind === 'node-unavailable' ||
                          emptyState?.kind === 'all-nodes-unavailable'
                            ? html`<div
                                class="empty empty--unavailable"
                                role="status"
                                data-testid="native-node-unavailable-empty"
                              >
                                <span class="badge badge--warn">Unavailable</span>
                                <span class="empty-unavailable-message">${emptyState.message}</span>
                                ${emptyState.nodeReasons?.length
                                  ? html`<ul class="empty-unavailable-list">
                                      ${emptyState.nodeReasons.map(
                                        (entry) =>
                                          html`<li>
                                            <strong>${entry.label}:</strong> ${entry.reason}
                                          </li>`,
                                      )}
                                    </ul>`
                                  : nothing}
                              </div>`
                            : nothing}${groupedWorkspaces.map(
                            (group) => html`
                              <div class="group-label">${group.name}</div>
                              ${group.choices.map((choice) => {
                                const index = indexByKey.get(choice.key) ?? -1;
                                const isSelected = !this.customCwd && choice.key === this.value;
                                const isActive = index === this.activeIndex;
                                const unavailable = this.isChoiceUnavailable(choice, nodeById);
                                return html`
                                  <button
                                    type="button"
                                    class="option"
                                    role="option"
                                    tabindex="-1"
                                    data-workspace-index=${index}
                                    data-workspace-key=${choice.key}
                                    data-choice-value=${choice.key}
                                    data-choice-label=${choice.label}
                                    data-active=${String(isActive)}
                                    aria-selected=${String(isSelected)}
                                    ?disabled=${unavailable}
                                    @mouseenter=${() => {
                                      if (!unavailable) this.activeIndex = index;
                                    }}
                                    @click=${() => this.pickWorkspace(choice)}
                                  >
                                    <span class="option-body">
                                      <span class="option-label">${choice.label}</span>
                                      <span class="option-path">${choice.cwd}</span>
                                    </span>
                                    <span class="option-meta">
                                      ${unavailable
                                        ? this.renderBadge('Unavailable', 'fail')
                                        : state.showNodePills
                                          ? this.renderBadge(choice.executionNodeId, 'default')
                                          : nothing}
                                      <span class="check" aria-hidden="true"
                                        >${isSelected ? '✓' : ''}</span
                                      >
                                    </span>
                                  </button>
                                `;
                              })}
                            `,
                          )}`}
                    </div>

                    <div class="footer">
                      <span>↑↓ Navigate · Enter Select · Esc Close</span>
                      <button
                        type="button"
                        class="btn btn--link"
                        data-testid="native-switch-to-custom"
                        @click=${() => this.switchTab('custom')}
                      >
                        Custom folder…
                      </button>
                    </div>
                  `
                : html`
                    <div class="custom-body" data-testid="native-custom-folder-panel">
                      ${state.showCustomNodePills
                        ? html`<div class="field">
                            <span class="field-label">Target node</span>
                            <div
                              class="pills"
                              role="group"
                              aria-label="Choose node for custom folder"
                              data-testid="native-custom-node-pills"
                            >
                              ${state.nodes.map((node) => {
                                const unavailable = !node.available;
                                const tooltip =
                                  node.customUnavailableReason ?? node.unavailableReason ?? '';
                                return html`
                                  <button
                                    type="button"
                                    class="pill ${unavailable ? 'pill--unavailable' : ''}"
                                    data-custom-node-pill=${node.id}
                                    data-node-available=${String(node.available)}
                                    aria-pressed=${String(state.customTargetNodeId === node.id)}
                                    title=${tooltip || nothing}
                                    ?disabled=${!node.available || !node.customAllowed}
                                    @click=${() => this.selectCustomNode(node.id)}
                                  >
                                    ${unavailable
                                      ? html`<span class="pill-warn-dot" aria-hidden="true"></span>`
                                      : nothing}
                                    <span>${node.label}</span>
                                    ${unavailable
                                      ? html`<span class="pill-count pill-count--warn"
                                          >unavailable</span
                                        >`
                                      : nothing}
                                  </button>
                                `;
                              })}
                            </div>
                          </div>`
                        : nothing}

                      <div class="field">
                        <label class="field-label" for="native-modal-custom-cwd-input">
                          <span>Folder path</span>
                          ${customTargetNode
                            ? html`<span class="badge badge--accent"
                                >${customTargetNode.label}</span
                              >`
                            : nothing}
                        </label>
                        <input
                          id="native-modal-custom-cwd-input"
                          class="input"
                          type="text"
                          data-testid="native-modal-custom-cwd"
                          placeholder=${customTargetNode?.homeDirectory || '/path/to/any/folder'}
                          .value=${this.customPath}
                          ?disabled=${!customTargetNode?.available ||
                          !customTargetNode?.customAllowed}
                          @input=${(event: Event) => {
                            event.stopPropagation();
                            this.customPath = (event.target as HTMLInputElement).value;
                            this.customError = '';
                          }}
                          @keydown=${(event: KeyboardEvent) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              this.confirmCustomFolder();
                            }
                          }}
                        />
                      </div>

                      ${customRoots.length > 0
                        ? html`<div class="roots-section">
                            <span class="field-label">Quick roots & recent folders</span>
                            <div class="root-chips" data-testid="native-custom-root-chips">
                              ${customRoots.map(
                                (root) => html`
                                  <button
                                    type="button"
                                    class="root-chip"
                                    title=${root.path}
                                    @click=${() => {
                                      this.customPath = root.path;
                                      this.customError = '';
                                      this.renderRoot
                                        .querySelector<HTMLInputElement>(
                                          '[data-testid="native-modal-custom-cwd"]',
                                        )
                                        ?.focus();
                                    }}
                                  >
                                    <span class="root-chip-kind">${root.kind}</span>
                                    <span>${root.label}</span>
                                    <span class="root-chip-path">${root.path}</span>
                                  </button>
                                `,
                              )}
                            </div>
                          </div>`
                        : nothing}
                      ${this.customError || customUnavailableNotice
                        ? html`<div class="error-banner" role="alert">
                            ${this.customError || customUnavailableNotice}
                          </div>`
                        : nothing}
                    </div>

                    <div class="footer">
                      <span>Launch a Farmslot Chat session in any directory on the node.</span>
                      <div class="footer-actions">
                        <button type="button" class="btn" @click=${() => this.closeModal(true)}>
                          Cancel
                        </button>
                        <button
                          type="button"
                          class="btn btn--primary"
                          data-testid="native-modal-custom-confirm"
                          ?disabled=${!this.customPath.trim() ||
                          !customTargetNode?.available ||
                          !customTargetNode?.customAllowed}
                          @click=${() => this.confirmCustomFolder()}
                        >
                          Use this folder
                        </button>
                      </div>
                    </div>
                  `}
            </section>
          </div>`
        : nothing}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-workspace-picker': NativeWorkspacePicker;
  }
}
