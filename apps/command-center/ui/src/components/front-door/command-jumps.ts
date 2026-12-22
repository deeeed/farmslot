import { html, type LitElement, nothing } from 'lit';

import { getLoadedCommandPaletteBuilder } from '../app-shell/lazy-modal-bridges.js';
import { shellLazyPanels } from '../app-shell/lazy-panels.js';
import { handleCommandPaletteSelect } from '../app-shell/navigation-controller.js';
import type { AppShellHost } from '../app-shell/types.js';
import {
  type CommandPaletteItem,
  filterCommandPaletteItems,
} from '../shared/command-palette-model.js';

const SHOWN = 5;

/** Pages, runs, slots and actions matching the Command Bar's words: the palette's own list. */
export class CommandJumps {
  private loading = false;

  constructor(private readonly host: LitElement) {}

  load(): void {
    if (this.loading) return;
    this.loading = true;
    void shellLazyPanels.load('command-palette').then((loaded) => {
      // Without it the bar still sends; the next focus tries again.
      this.loading = loaded;
      this.host.requestUpdate();
    });
  }

  private items(shell: AppShellHost, text: string): CommandPaletteItem[] {
    const build = getLoadedCommandPaletteBuilder();
    // A sentence is for the lead. One or two words may name a place.
    if (!build || text.trim().length < 2 || text.trim().split(/\s+/).length > 3) return [];
    const items = build({
      route: shell.route,
      featureFlags: shell.featureFlags,
      runs: shell.runs,
      slots: shell.fleetSlots,
      needsYouCount: shell.needsYouCount,
      connection: shell.connection,
      nativeNodeParam: shell.nativeNodeParam,
    });
    return filterCommandPaletteItems(items, text).slice(0, SHOWN);
  }

  private move(event: KeyboardEvent, left: () => void): void {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step || !(event.currentTarget instanceof HTMLElement)) return;
    event.preventDefault();
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>('.jump')];
    const next = all.findIndex((each) => each.matches(':focus')) + step;
    if (next < 0) left();
    else all[Math.min(next, all.length - 1)]?.focus();
  }

  render(shell: AppShellHost, text: string, on: { picked: () => void; left: () => void }) {
    const items = this.items(shell, text);
    if (!items.length) return nothing;
    return html`<ul
      class="jumps panel"
      aria-label="Jump to"
      @keydown=${(event: KeyboardEvent) => this.move(event, on.left)}
    >
      ${items.map(
        (item) =>
          html`<li>
            <button
              type="button"
              class="jump"
              data-testid="command-bar-jump"
              @click=${() => {
                on.picked();
                handleCommandPaletteSelect(shell, item);
              }}
            >
              <span>${item.title}</span><span class="muted">${item.subtitle ?? item.category}</span>
            </button>
          </li>`,
      )}
    </ul>`;
  }
}
