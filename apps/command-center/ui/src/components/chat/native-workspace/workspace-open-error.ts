/**
 * What the preview says when `path` cannot open: a missing file is named plainly, and any other
 * failure keeps only the first line of its message.
 */
export function workspaceOpenError(path: string, error: unknown): string {
  if ((error as { code?: unknown }).code === 'NOT_FOUND') return `${path} was not found.`;
  const reason = ((error as Error).message || 'unknown error').split('\n')[0];
  return `Could not open ${path}: ${reason}`;
}
