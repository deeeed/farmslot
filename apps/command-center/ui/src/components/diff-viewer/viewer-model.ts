import type * as monaco from 'monaco-editor';

/**
 * Monaco rejects the delayed work of a model that goes away, such as highlighting the word at the
 * caret, and nobody waits for it. A cancellation is no failure: Monaco's own error handler skips it
 * by this name, but a rejected promise never reaches that handler.
 */
function ignoreCancellation(event: PromiseRejectionEvent): void {
  const reason: unknown = event.reason;
  if (reason instanceof Error && reason.name === 'Canceled' && reason.message === 'Canceled')
    event.preventDefault();
}

/** The model of one viewer. A file that is open in two panes has a model in each. */
export function createViewerModel(
  m: typeof monaco,
  viewer: { filePath: string; filename: string; content: string; language: string },
): monaco.editor.ITextModel {
  // The same listener again is no second one.
  window.addEventListener('unhandledrejection', ignoreCancellation);
  let uri = m.Uri.parse(`file:///${viewer.filePath || viewer.filename || 'untitled'}`);
  if (m.editor.getModel(uri)) uri = uri.with({ query: 'other-pane' });
  return m.editor.createModel(viewer.content, viewer.language, uri);
}
