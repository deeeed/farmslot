import { html, nothing, type TemplateResult } from 'lit';

import type { NativeDisplayMode } from '@farmslot/protocol/native-session-models/display-mode';
import type { NativeSlashCommandSpec } from '@farmslot/protocol/native-session-models/slash-commands';

export {
  buildCompactSlashPrompt,
  buildVisualSlashPrompt,
  DEFAULT_SLASH_MATCH_LIMIT,
  dispatchSlashCommand,
  isKnownSlashCommandDraft,
  matchSlashCommandQuery,
  mergeSlashCommandCatalog,
  type MergeSlashCommandCatalogOptions,
  NATIVE_SLASH_COMMANDS,
  type NativeSlashCommandAction,
  type NativeSlashCommandId,
  type NativeSlashCommandOptions,
  type NativeSlashCommandSource,
  type NativeSlashCommandSpec,
  selectSlashCommandItem,
} from '@farmslot/protocol/native-session-models/slash-commands';

export function renderSlashCommandMenu(options: {
  matches: readonly NativeSlashCommandSpec[];
  activeIndex: number;
  currentMode: NativeDisplayMode;
  onSelect: (spec: NativeSlashCommandSpec) => void;
}): TemplateResult | typeof nothing {
  const { matches, activeIndex, currentMode, onSelect } = options;
  if (!matches.length) return nothing;
  const boundedIndex = Math.max(0, Math.min(activeIndex, matches.length - 1));
  return html`<div
    class="slash-menu"
    role="listbox"
    aria-label="Slash commands"
    data-testid="native-slash-menu"
  >
    ${matches.map((spec, index) => {
      const isSelected = index === boundedIndex;
      const isActiveMode =
        spec.source !== 'skill' && spec.source !== 'runner' && spec.id === currentMode;
      return html`<button
        type="button"
        role="option"
        aria-selected=${isSelected ? 'true' : 'false'}
        class="slash-menu-item ${isSelected ? 'selected' : ''}"
        data-testid=${`native-slash-item-${spec.id}`}
        @mousedown=${(event: MouseEvent) => {
          event.preventDefault();
        }}
        @click=${() => onSelect(spec)}
      >
        <span class="slash-menu-cmd">${spec.usage}</span>
        <span class="slash-menu-desc">${spec.description}</span>
        <span class="slash-menu-badge ${isActiveMode ? 'active' : ''}"
          >${isActiveMode ? 'Active' : spec.badge}</span
        >
      </button>`;
    })}
  </div>`;
}
