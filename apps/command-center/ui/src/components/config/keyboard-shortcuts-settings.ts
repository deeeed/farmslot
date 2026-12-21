import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import { isKeyboardShortcutChord } from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { APPLE_PLATFORM, chordFromEvent, formatChord } from '../../utils/keyboard-chord.js';
import {
  matchesShortcutSearch,
  reservedShortcutWarning,
  shortcutConflict,
} from '../../utils/keyboard-shortcuts-conflicts.js';
import {
  liveShortcutBindings,
  subscribeShortcutBindings,
} from '../../utils/keyboard-shortcuts-live.js';
import {
  onPlatform,
  SHORTCUT_ACTIONS,
  SHORTCUT_GROUP_IDS,
  SHORTCUT_GROUP_TITLES,
  type ShortcutAction,
} from '../../utils/keyboard-shortcuts-registry.js';
import {
  resetAllShortcuts,
  saveShortcutOverride,
  shortcutOverrides,
} from '../../utils/keyboard-shortcuts-store.js';
import { operatorPrefsSyncError } from '../../utils/operator-prefs.js';
import { shortcutKeys } from '../shared/keyboard-shortcuts-reference.js';

/** Message key of the whole table, such as a failed Reset all. */
const ALL = '*';

/** What the last recording or save said about one action, or about all of them. */
interface RowMessage {
  id: string;
  tone: 'error' | 'warn';
  text: string;
}

/** Settings → Shortcuts: every shortcut, searchable, with the customizable ones rebindable. */
@customElement('keyboard-shortcuts-settings')
export class KeyboardShortcutsSettings extends LitElement {
  @state() private query = '';
  @state() private recording: string | null = null;
  @state() private message: RowMessage | null = null;
  private stopBindings?: () => void;

  static styles = css`
    :host {
      display: block;
      padding: 16px;
      max-width: 860px;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 12px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    h2 {
      font-size: 14px;
      color: ${unsafeCSS(colors.textPrimary)};
      margin: 0 0 4px;
    }
    h3 {
      font-size: 12px;
      color: ${unsafeCSS(colors.textPrimary)};
      margin: 18px 0 6px;
    }
    p {
      margin: 0 0 12px;
    }
    .toolbar {
      display: flex;
      gap: 8px;
      align-items: center;
      margin-bottom: 4px;
    }
    input[type='search'] {
      flex: 1;
      min-width: 0;
      padding: 6px 8px;
      font: inherit;
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 6px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    td {
      padding: 5px 6px;
      border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
      vertical-align: top;
    }
    td.keys {
      width: 34%;
    }
    td.actions {
      width: 1%;
      white-space: nowrap;
      text-align: right;
    }
    kbd {
      display: inline-block;
      margin: 0 4px 2px 0;
      padding: 1px 6px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 4px;
      background: ${unsafeCSS(colors.bgSurface)};
      color: ${unsafeCSS(colors.textPrimary)};
      font: inherit;
    }
    tr[data-customized] kbd {
      border-color: ${unsafeCSS(colors.accent)};
    }
    button {
      padding: 3px 8px;
      margin-left: 4px;
      font: inherit;
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 4px;
      cursor: pointer;
    }
    button:hover:not(:disabled) {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    button:focus-visible,
    input:focus-visible {
      outline: 1.5px solid ${unsafeCSS(colors.accent)};
      outline-offset: 1px;
    }
    button:disabled {
      cursor: default;
      opacity: 0.5;
    }
    button[data-recording] {
      border-color: ${unsafeCSS(colors.accent)};
    }
    .fixed {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .message {
      margin-top: 4px;
    }
    .message[data-tone='error'] {
      color: ${unsafeCSS(colors.statusFail)};
    }
    .message[data-tone='warn'] {
      color: ${unsafeCSS(colors.statusWarn)};
    }
  `;

  override connectedCallback(): void {
    super.connectedCallback();
    this.stopBindings = subscribeShortcutBindings(() => this.requestUpdate());
  }

  override disconnectedCallback(): void {
    this.stopBindings?.();
    super.disconnectedCallback();
  }

  /** Runs a save, showing on row `id` (or above the table for `ALL`) why it failed. */
  private async run(id: string, save: () => Promise<void>): Promise<void> {
    try {
      await save();
    } catch (error) {
      this.message = {
        id,
        tone: 'error',
        text: `Not saved: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** Back to the defaults, unless another action took one of them meanwhile. */
  private reset(action: ShortcutAction): void {
    const bindings = liveShortcutBindings();
    for (const chord of action.defaults) {
      const holder = shortcutConflict(action.id, chord, bindings, APPLE_PLATFORM);
      if (holder) {
        this.message = {
          id: action.id,
          tone: 'error',
          text: `${formatChord(chord, APPLE_PLATFORM)} is now ${holder.label}. Rebind that one first.`,
        };
        return;
      }
    }
    this.message = null;
    void this.run(action.id, () => saveShortcutOverride(action.id, null));
  }

  /** One press while recording: refuse text keys and taken chords, warn about reserved ones. */
  private onRecordKey(action: ShortcutAction, event: KeyboardEvent): void {
    if (this.recording !== action.id) return;
    // The press is the recording's, so no shortcut of the page or the shell may also run it.
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      this.recording = null;
      return;
    }
    const chord = chordFromEvent(event, APPLE_PLATFORM);
    if (!chord) return;
    const label = formatChord(chord, APPLE_PLATFORM);
    this.recording = null;
    if (!isKeyboardShortcutChord(chord)) {
      this.message = {
        id: action.id,
        tone: 'error',
        text: `${label} types text. Add Cmd, Ctrl or Alt.`,
      };
      return;
    }
    const holder = shortcutConflict(action.id, chord, liveShortcutBindings(), APPLE_PLATFORM);
    if (holder) {
      this.message = {
        id: action.id,
        tone: 'error',
        text: `${label} is already ${holder.label} (${SHORTCUT_GROUP_TITLES[holder.group]}). Rebind that one first.`,
      };
      return;
    }
    const warning = reservedShortcutWarning(chord, APPLE_PLATFORM);
    this.message = warning ? { id: action.id, tone: 'warn', text: warning } : null;
    void this.run(action.id, () => saveShortcutOverride(action.id, chord));
  }

  private renderActions(action: ShortcutAction, customized: boolean) {
    if (!action.customizable) return html`<span class="fixed">Fixed</span>`;
    const recording = this.recording === action.id;
    return html`<button
        type="button"
        data-testid=${`shortcut-record-${action.id}`}
        ?data-recording=${recording}
        aria-label=${`Record a shortcut for ${action.label}`}
        @click=${() => {
          this.message = null;
          this.recording = recording ? null : action.id;
        }}
        @keydown=${(event: KeyboardEvent) => this.onRecordKey(action, event)}
        @blur=${() => {
          if (this.recording === action.id) this.recording = null;
        }}
      >
        ${recording ? 'Press keys… (Esc cancels)' : 'Record'}</button
      ><button
        type="button"
        data-testid=${`shortcut-reset-${action.id}`}
        ?disabled=${!customized}
        @click=${() => this.reset(action)}
      >
        Reset
      </button>`;
  }

  private renderMessage(id: string) {
    const message = this.message?.id === id ? this.message : null;
    if (!message) return nothing;
    return html`<div
      class="message"
      data-tone=${message.tone}
      data-testid=${id === ALL ? 'shortcuts-message' : `shortcut-message-${id}`}
      role=${message.tone === 'error' ? 'alert' : 'status'}
    >
      ${message.text}
    </div>`;
  }

  private renderRow(action: ShortcutAction, keys: readonly string[], customized: boolean) {
    return html`<tr data-shortcut-id=${action.id} ?data-customized=${customized}>
      <td>${action.label} ${this.renderMessage(action.id)}</td>
      <td class="keys" data-testid=${`shortcut-keys-${action.id}`}>
        ${keys.map((key) => html`<kbd>${key}</kbd>`)}
      </td>
      <td class="actions">${this.renderActions(action, customized)}</td>
    </tr>`;
  }

  override render() {
    const bindings = liveShortcutBindings();
    const overrides = shortcutOverrides();
    const syncError = operatorPrefsSyncError();
    const groups = SHORTCUT_GROUP_IDS.map((group) => ({
      group,
      rows: SHORTCUT_ACTIONS.filter(
        (action) => action.group === group && onPlatform(action, APPLE_PLATFORM),
      )
        .map((action) => ({ action, keys: shortcutKeys(action, bindings, APPLE_PLATFORM) }))
        .filter(({ action, keys }) => matchesShortcutSearch(action, keys, this.query)),
    })).filter(({ rows }) => rows.length > 0);
    return html`
      <h2 data-settings-section="shortcuts">Keyboard Shortcuts</h2>
      <p>
        Saved to your account, so Command Center on the web and on the desktop use the same keys.
        The
        <kbd>?</kbd> list and the desktop menus show what you choose here.
        ${syncError ? html`<br />Not synced: ${syncError}` : nothing}
      </p>
      <div class="toolbar">
        <input
          type="search"
          placeholder="Search shortcuts or keys"
          aria-label="Search shortcuts"
          data-testid="shortcuts-search"
          .value=${this.query}
          @input=${(event: Event) => (this.query = (event.target as HTMLInputElement).value)}
        />
        <button
          type="button"
          data-testid="shortcuts-reset-all"
          ?disabled=${Object.keys(overrides).length === 0}
          @click=${() => {
            this.message = null;
            void this.run(ALL, resetAllShortcuts);
          }}
        >
          Reset all to defaults
        </button>
      </div>
      ${this.renderMessage(ALL)}
      ${groups.length === 0
        ? html`<p data-testid="shortcuts-empty">No shortcut matches.</p>`
        : nothing}
      ${groups.map(
        ({ group, rows }) =>
          html`<h3>${SHORTCUT_GROUP_TITLES[group]}</h3>
            <table data-testid=${`shortcuts-group-${group}`}>
              ${rows.map(({ action, keys }) =>
                this.renderRow(action, keys, Object.hasOwn(overrides, action.id)),
              )}
            </table>`,
      )}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'keyboard-shortcuts-settings': KeyboardShortcutsSettings;
  }
}
