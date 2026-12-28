import { html, nothing, type TemplateResult } from 'lit';

import type { DropItem } from '@farmslot/protocol';

import './drop-changes-view.js';
import './drop-diagram-editor.js';
import '../shared/raw-content-viewer.js';

import type { DropAnnotationsController } from './drop-annotations-controller.js';
import { renderAnnotatedBody, renderAnnotateToggle } from './drop-annotations-renderers.js';
import type { DropTool, DropToolsController } from './drop-tools-controller.js';

const TOOLS: Record<DropTool, { label: string; does: string }> = {
  changes: { label: 'Changes', does: 'What changed since the previous revision' },
  diagram: { label: 'Edit diagram', does: 'Edit the Mermaid source and propose the change' },
};

/** A text or link drop's own text. A one-word label with an extension, `config.yaml`, names its format. */
export function renderDropText(drop: Pick<DropItem, 'text' | 'label'>): TemplateResult {
  const label = drop.label?.trim() ?? '';
  return html`<div class="text-preview">
    <raw-content-viewer
      class="text-pre"
      .content=${drop.text}
      .fileName=${/\s/.test(label) ? undefined : label}
    ></raw-content-viewer>
  </div>`;
}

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
 * The previewed drop with its notes, and the open tool over both. An edit goes where the notes go;
 * when that is nowhere, the reader chooses, so it never quietly goes to another session.
 */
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
            .defaultTarget=${notes.target ?? null}
            @drop-diagram-empty=${() => tools.closeEmpty()}
          ></drop-diagram-editor>`}
    </div>`,
  );
}
