import { resolvePathLinkTarget, splitFilePathPosition } from '../../../utils/t3/fileLinks.js';
import { isAbsolutePath, workspaceRelativeFilePath } from '../../../utils/t3/path.js';

/**
 * Where a path in a message points, relative to the checkout at `root`. Relative paths start at
 * the session's folder. Undefined for one outside the checkout.
 */
export function workspaceLinkPath(path: string, cwd: string, root = cwd): string | undefined {
  const absolute = path.startsWith('~/')
    ? splitFilePathPosition(resolvePathLinkTarget(path, cwd)).path
    : path;
  const relative = isAbsolutePath(absolute)
    ? workspaceRelativeFilePath(absolute, root)
    : root === cwd
      ? absolute.replace(/^(?:\.\/)+/, '')
      : workspaceRelativeFilePath(
          `${cwd.replace(/\/+$/, '')}/${absolute.replace(/^(?:\.\/)+/, '')}`,
          root,
        );
  if (!relative || relative === '.' || relative.split('/').includes('..')) return undefined;
  return relative;
}
