// A unified patch as inert HTML with its lines coloured, for diff-of-diffs and for the exported
// report. Neither may load a highlighter: the export runs no script at all.

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export type PatchLineKind = 'add' | 'del' | 'hunk' | 'file' | 'text';

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const FILE_LINE =
  /^(?:diff --git |index |Index: |={10,}|--- |\+\+\+ |(?:new|deleted) file mode |(?:old|new) mode |similarity index |rename (?:from|to) |Binary files )/;

/**
 * The kind of each line. The counts of a hunk's header say where it ends, so a removed line that
 * starts with `-- ` is never taken for the header of the next file.
 */
export function patchLineKinds(lines: readonly string[]): PatchLineKind[] {
  let [removed, added] = [0, 0];
  return lines.map((line) => {
    if (removed > 0 || added > 0) {
      if (line.startsWith('\\')) return 'text';
      if (line.startsWith('+')) {
        added--;
        return 'add';
      }
      if (line.startsWith('-')) {
        removed--;
        return 'del';
      }
      added--;
      removed--;
      return 'text';
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      removed = Number(hunk[1] ?? 1);
      added = Number(hunk[2] ?? 1);
      return 'hunk';
    }
    if (FILE_LINE.test(line)) return 'file';
    // Some retained patches have no hunk header to count from.
    if (line.startsWith('+')) return 'add';
    return line.startsWith('-') ? 'del' : 'text';
  });
}

/** Neighbouring lines of one kind share an element, so a long patch stays a small document. */
export function renderColoredPatch(text: string): string {
  const lines = text.replace(/\n$/, '').split('\n');
  const kinds = patchLineKinds(lines);
  let html = '';
  for (let start = 0, end = 0; start < lines.length; start = end) {
    while (end < lines.length && kinds[end] === kinds[start]) end++;
    html += `<span class="d-${kinds[start]}">${escapeHtml(lines.slice(start, end).join('\n'))}</span>`;
  }
  return `<pre class="diff" tabindex="0">${html}</pre>`;
}

export const COLORED_PATCH_CSS = `
.diff{white-space:pre;overflow:auto;max-height:520px;margin:0;padding:8px 0;background:#0a0a0f;color:#d0d0dc;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
.diff span{display:block;min-width:max-content;padding:0 12px}
.diff .d-add{background:#12301d;color:#b4f1c6}
.diff .d-del{background:#3a171c;color:#ffc9ce}
.diff .d-hunk{background:#1b1d3a;color:#b9c0ff}
.diff .d-file{color:#ffd88a;font-weight:700}
`;
