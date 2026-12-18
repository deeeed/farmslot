import { html, type TemplateResult } from 'lit';

import type { TabularPreviewContext } from '../../shared/tabular-preview.js';

type TabularPreviewRenderer = (ctx: TabularPreviewContext) => TemplateResult;

let loadedRenderer: TabularPreviewRenderer | undefined;
let inflightLoad: Promise<TabularPreviewRenderer> | undefined;
let loadFailed = false;

export function getLoadedCsvPreviewRenderer(): TabularPreviewRenderer | undefined {
  return loadedRenderer;
}

export function hasCsvPreviewLoadFailed(): boolean {
  return loadFailed;
}

/** Dynamically imports the shared CSV/TSV preview chunk on first tabular file view. */
export function loadCsvPreviewRenderer(onReady: () => void): void {
  if (loadedRenderer || loadFailed) return;
  if (!inflightLoad) {
    inflightLoad = import('../../shared/tabular-preview.js')
      .then((mod) => {
        loadedRenderer = mod.renderTabularPreview;
        return loadedRenderer;
      })
      .finally(() => {
        inflightLoad = undefined;
      });
  }
  void inflightLoad.then(
    () => onReady(),
    (error: unknown) => {
      // Fall back to raw source cleanly if a stale deploy chunk fails to fetch.
      console.debug('[native-workspace] tabular preview chunk load failed:', error);
      loadFailed = true;
      onReady();
    },
  );
}

export function renderPendingCsvPreview(): TemplateResult {
  return html`<p class="empty" data-testid="workspace-csv-loading">Loading table preview…</p>`;
}
