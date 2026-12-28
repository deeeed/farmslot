import type * as monaco from 'monaco-editor';

/** The model of one viewer. A file that is open in two panes has a model in each. */
export function createViewerModel(
  m: typeof monaco,
  viewer: { filePath: string; filename: string; content: string; language: string },
): monaco.editor.ITextModel {
  // An absolute path already starts with the slash, and Monaco refuses a second one.
  const path = (viewer.filePath || viewer.filename || 'untitled').replace(/^\/+/, '');
  let uri = m.Uri.parse(`file:///${path}`);
  if (m.editor.getModel(uri)) uri = uri.with({ query: 'other-pane' });
  return m.editor.createModel(viewer.content, viewer.language, uri);
}

/**
 * Puts the caret where a position asks for it, which nobody clicked. Monaco would highlight the
 * word there a moment later, and when the file goes before that, it leaves a rejected promise that
 * nothing handles. With the highlight off meanwhile it plans nothing; the next click does.
 */
export function placeCaret(
  editor: monaco.editor.IStandaloneCodeEditor,
  position: monaco.IPosition,
): void {
  editor.updateOptions({ occurrencesHighlight: 'off' });
  editor.setPosition(position);
  editor.updateOptions({ occurrencesHighlight: 'singleFile' });
}
