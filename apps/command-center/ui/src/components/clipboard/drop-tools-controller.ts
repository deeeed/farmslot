import type { LitElement, ReactiveController } from 'lit';

import type { DropItem } from '@farmslot/protocol';

import { MAX_PREVIEW_BYTES } from '../../artifact-response.js';

import { DropMarkdownLoader, type DropMarkdownRead } from './clipboard-markdown-loader.js';
import { isMarkdownArtifact } from './clipboard-panel-model.js';
import { dropComparePair } from './drop-changes-model.js';
import { extractDiagramBlocks } from './drop-diagram-model.js';

export type DropTool = 'changes' | 'diagram';

export interface DropToolsSubject {
  drop?: DropItem;
  /** Where the drop's file can be read, once the preview has its grant. */
  contentUrl?: string;
  /** A Markdown drop's text, once the preview has read it. */
  markdown?: string;
}

const hasDiagrams = (text: string, contentType: string) =>
  text.includes('mermaid') && extractDiagramBlocks(text, contentType).length > 0;

/**
 * The tools a previewed drop offers over its preview: what changed since its previous revision, and
 * its Mermaid diagrams as text. Shared by the Drops page and the preview beside Chat. The preview
 * stays mounted under an open tool, so closing the tool shows it as it was.
 */
export class DropToolsController implements ReactiveController {
  open?: DropTool;
  drop?: DropItem;
  private key = '';
  /** Whether this version has diagrams; undefined until its text was read. */
  private diagrams?: boolean;
  private readonly source: DropMarkdownLoader;

  constructor(
    private readonly host: LitElement,
    read: DropMarkdownRead,
  ) {
    host.addController(this);
    this.source = new DropMarkdownLoader(read, () => host.requestUpdate());
  }

  hostConnected(): void {
    // Capture, registered before the notes' own listener and any fullscreen frame inside the host:
    // Escape closes the tool on top first.
    window.addEventListener('keydown', this.onKeyDown, true);
  }

  hostDisconnected(): void {
    window.removeEventListener('keydown', this.onKeyDown, true);
    this.source.reset();
  }

  get tools(): readonly DropTool[] {
    const tools: DropTool[] = [];
    if (dropComparePair(this.drop)) tools.push('changes');
    // An open editor stays while a new version is read, or has no diagrams: it may hold a draft.
    if (this.diagrams || this.open === 'diagram') tools.push('diagram');
    return tools;
  }

  /** Follows the previewed drop: another drop closes the tool, a new version of it does not. */
  sync({ drop, contentUrl, markdown }: DropToolsSubject): void {
    const artifact = drop?.artifact;
    const key = drop && artifact ? `${drop.id}:${artifact.sha256}:${artifact.contentType}` : '';
    if (drop?.id !== this.drop?.id) this.open = undefined;
    this.drop = drop;
    if (key !== this.key) {
      this.key = key;
      this.diagrams = undefined;
      this.source.reset();
    }
    if (this.open === 'changes' && !dropComparePair(drop)) this.open = undefined;
    if (!drop || !artifact || this.diagrams !== undefined) return;
    if (isMarkdownArtifact(drop)) {
      if (markdown !== undefined) this.diagrams = hasDiagrams(markdown, artifact.contentType);
      return;
    }
    // The editor reads no larger file either.
    if (artifact.contentType !== 'text/html' || artifact.byteLength > MAX_PREVIEW_BYTES) return;
    // A failed read offers no editor; the preview itself shows whether the file is reachable.
    const { text } = this.source;
    if (text !== undefined) this.diagrams = hasDiagrams(text, artifact.contentType);
    else if (contentUrl) this.source.load({ key, url: contentUrl, sha256: artifact.sha256 });
  }

  toggle(tool: DropTool): void {
    this.open = this.open === tool ? undefined : tool;
    this.host.requestUpdate();
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const { open } = this;
    if (!open || event.key !== 'Escape' || event.isComposing) return;
    if (!event.composedPath().includes(this.host)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.toggle(open);
    // Focus was in the tool that is gone; its button is where the reader left the preview.
    void this.host.updateComplete.then(() =>
      this.host.renderRoot.querySelector<HTMLElement>(`[data-testid="drop-tool-${open}"]`)?.focus(),
    );
  };
}
