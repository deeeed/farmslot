import { html, nothing, type TemplateResult } from 'lit';

import './drop-changes-view.js';
import './drop-diagram-editor.js';

import type { DropAnnotationsController } from './drop-annotations-controller.js';
import { renderAnnotatedBody, renderAnnotateToggle } from './drop-annotations-renderers.js';
import type { DropTool, DropToolsController } from './drop-tools-controller.js';

const TOOLS: Record<DropTool, { label: string; does: string }> = {
  changes: { label: 'Changes', does: 'What changed since the previous revision' },
  diagram: { label: 'Edit diagram', does: 'Edit the Mermaid source and propose the change' },
};

/**
 * A button for each tool the drop has, then Annotate. An open tool covers what notes go on, so
 * Annotate waits until it is closed.
 */
export function renderDropActions(
  tools: DropToolsController,
  notes: DropAnnotationsController,
): TemplateResult {
  return html`${tools.tools.map(
    (tool) =>
      html`<button
        class="btn"
        data-testid="drop-tool-${tool}"
        aria-pressed=${tools.open === tool}
        title=${tools.open === tool ? 'Back to the preview (Escape)' : TOOLS[tool].does}
        @click=${() => tools.toggle(tool)}
      >
        ${TOOLS[tool].label}
      </button>`,
  )}${tools.open ? nothing : renderAnnotateToggle(notes)}`;
}

/**
 * Where an edit goes first: the session the notes go to. Null when the one chosen for them is gone,
 * so the edit does not quietly go to another.
 */
function editTarget(notes: DropAnnotationsController) {
  if (!notes.surface) return undefined;
  return notes.target ?? (notes.targetKey ? null : undefined);
}

/** The previewed drop with its notes, and the open tool over both. */
export function renderDropBody(
  tools: DropToolsController,
  notes: DropAnnotationsController,
  body: TemplateResult,
): TemplateResult {
  const { open, drop } = tools;
  if (!open) return renderAnnotatedBody(notes, body);
  return renderAnnotatedBody(
    notes,
    body,
    html`<div class="dn-tool" data-testid="drop-tool">
      ${open === 'changes'
        ? html`<drop-changes-view .drop=${drop}></drop-changes-view>`
        : html`<drop-diagram-editor
            .drop=${drop}
            .defaultTarget=${editTarget(notes)}
            @drop-diagram-empty=${() => tools.closeEmpty()}
          ></drop-diagram-editor>`}
    </div>`,
  );
}
