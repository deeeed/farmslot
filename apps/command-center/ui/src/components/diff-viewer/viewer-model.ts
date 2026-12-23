import type * as monaco from 'monaco-editor';

/** The model of one viewer. A file that is open in two panes has a model in each. */
export function createViewerModel(
  m: typeof monaco,
  viewer: { filePath: string; filename: string; content: string; language: string },
): monaco.editor.ITextModel {
  let uri = m.Uri.parse(`file:///${viewer.filePath || viewer.filename || 'untitled'}`);
  if (m.editor.getModel(uri)) uri = uri.with({ query: 'other-pane' });
  return m.editor.createModel(viewer.content, viewer.language, uri);
}
