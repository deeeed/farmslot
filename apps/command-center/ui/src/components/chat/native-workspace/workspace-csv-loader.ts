import { html, type TemplateResult } from 'lit';

import type { CsvTablePreviewContext } from './csv-table-preview.js';

type CsvPreviewRenderer = (ctx: CsvTablePreviewContext) => TemplateResult;

let loadedRenderer: CsvPreviewRenderer | undefined;
let inflightLoad: Promise<CsvPreviewRenderer> | undefined;

export function getLoadedCsvPreviewRenderer(): CsvPreviewRenderer | undefined {
  return loadedRenderer;
}

/** Dynamically imports the CSV/TSV preview chunk on first tabular file view. */
export function loadCsvPreviewRenderer(onReady: () => void): void {
  if (loadedRenderer) return;
  if (!inflightLoad) {
    inflightLoad = import('./csv-table-preview.js')
      .then((mod) => {
        loadedRenderer = mod.renderCsvTablePreview;
        return loadedRenderer;
      })
      .finally(() => {
        inflightLoad = undefined;
      });
  }
  void inflightLoad.then(() => onReady());
}

export function renderPendingCsvPreview(): TemplateResult {
  return html`<p class="empty" data-testid="workspace-csv-loading">Loading table preview…</p>`;
}
