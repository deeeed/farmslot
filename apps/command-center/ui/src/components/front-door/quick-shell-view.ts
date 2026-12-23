// What the Quick Shell drawer shows around its terminal: buttons for the node and folder, and the
// one that starts the shell.
import { html } from 'lit';

import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';
import { folderName } from '../shared/recent-folders.js';

export function renderShellNodes(
  nodes: readonly string[],
  chosen: string,
  onPick: (nodeId: string) => void,
) {
  return html`<div role="group" aria-label="Node">
    ${renderChoiceButtons({
      options: nodes,
      value: chosen,
      testId: 'quick-shell-node',
      onSelect: onPick,
    })}
  </div>`;
}

export function renderShellFolders(input: {
  folders: readonly string[];
  chosen: string;
  /** Typed and not chosen yet. */
  draft: string | undefined;
  onPick: (path: string) => void;
  onInput: (draft: string) => void;
  onChange: () => void;
}) {
  const { folders, chosen } = input;
  return html`<div class="folders" role="group" aria-label="Folder">
    ${renderChoiceButtons({
      options: folders,
      value: chosen,
      labels: Object.fromEntries(
        folders.map((path, index) => [path, html`<kbd>${index + 1}</kbd> ${folderName(path)}`]),
      ),
      hints: Object.fromEntries(
        folders.filter((path) => folderName(path) !== path).map((path) => [path, path]),
      ),
      testId: 'quick-shell-folder',
      onSelect: input.onPick,
    })}
    <input
      data-testid="quick-shell-cwd"
      aria-label="Another folder"
      placeholder="Another folder"
      spellcheck="false"
      autocapitalize="off"
      .value=${input.draft ?? (folders.includes(chosen) ? '' : chosen)}
      @input=${(event: InputEvent) => {
        if (event.target instanceof HTMLInputElement) input.onInput(event.target.value);
      }}
      @change=${input.onChange}
    />
  </div>`;
}

export function renderLauncher(input: { target: string; opening: boolean; onStart: () => void }) {
  // Never disabled while it opens: that would drop the keyboard, and Escape with it.
  return html`<div class="start">
    <button
      type="button"
      class="btn primary"
      data-testid="quick-shell-start"
      aria-disabled=${String(input.opening)}
      @click=${input.onStart}
    >
      ${input.opening ? 'Opening shell…' : 'Start shell'}
    </button>
    <code data-testid="quick-shell-target">${input.target}</code>
    <span class="muted">
      <kbd>Enter</kbd> start <kbd>1</kbd>–<kbd>3</kbd> folder <kbd>←</kbd> <kbd>→</kbd> node
      <kbd>Esc</kbd> hide
    </span>
  </div>`;
}
