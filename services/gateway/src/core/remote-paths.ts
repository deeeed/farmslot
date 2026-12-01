import path from 'node:path';

export function isShellHomePath(inputPath: string): boolean {
  return inputPath === '~' || inputPath.startsWith('~/');
}

export function normalizeRemotePath(inputPath: string): string {
  return path.posix.normalize(inputPath.replaceAll('\\', '/'));
}

export function shellExpressionForRemotePath(inputPath: string): string {
  const normalizedPath = normalizeRemotePath(inputPath);
  if (!isShellHomePath(normalizedPath)) {
    return `'${normalizedPath.replaceAll("'", `'\\''`)}'`;
  }
  const suffix = normalizedPath === '~' ? '' : normalizedPath.slice(1);
  const escapedSuffix = suffix.replace(/["\\$`]/g, '\\$&');
  return `"${'${HOME}'}${escapedSuffix}"`;
}

export function resolvePathWithinRemoteBase(basePath: string, relativePath: string): string | null {
  const normalizedBasePath = normalizeRemotePath(basePath);
  const normalizedRelativePath = normalizeRemotePath(relativePath);
  if (path.posix.isAbsolute(normalizedRelativePath)) return null;
  const targetPath = path.posix.normalize(
    path.posix.join(normalizedBasePath, normalizedRelativePath),
  );
  const relativeTargetPath = path.posix.relative(normalizedBasePath, targetPath);
  if (
    relativeTargetPath === '..' ||
    relativeTargetPath.startsWith('../') ||
    path.posix.isAbsolute(relativeTargetPath)
  ) {
    return null;
  }
  return targetPath;
}

export function isInsideSingleQuotes(command: string, offset: number): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < offset; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < offset) {
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    }
  }
  return quote === "'";
}

export function isHomeEnvRef(value: string): boolean {
  return value.startsWith('${HOME}') || value.startsWith('$HOME');
}

export function remotePathMatchVariants(root: string): string[] {
  const variants = [root, root.replaceAll("'", "'\\''")];
  if (isShellHomePath(root)) {
    const suffix = root === '~' ? '' : root.slice(1);
    const escapedSuffix = suffix.replace(/["\\$`]/g, '\\$&');
    variants.push(`\${HOME}${escapedSuffix}`, `$HOME${escapedSuffix}`);
  }
  return [...new Set(variants)];
}

/** A shell-quoted path may contain apostrophe escapes or ${HOME} expansion instead of the raw root. */
export function commandIncludesRemotePath(command: string, root: string): boolean {
  return remotePathMatchVariants(root).some((variant) => {
    if (!isHomeEnvRef(variant)) return command.includes(variant);
    let from = 0;
    while (from < command.length) {
      const idx = command.indexOf(variant, from);
      if (idx === -1) return false;
      if (!isInsideSingleQuotes(command, idx)) return true;
      from = idx + variant.length;
    }
    return false;
  });
}

export function nodePathParams(fullPath: string): { root: string; relPath: string } {
  // '~' is resolved by the node's own expandTilde (commands/fs.ts confinedPath),
  // so home-relative paths like ~/farmslot-node/support/... are valid remote
  // roots — the gateway cannot expand them because the remote home is unknown here.
  if (fullPath === '~' || fullPath.startsWith('~/')) {
    return { root: '~', relPath: fullPath === '~' ? '' : fullPath.slice(2) };
  }
  const root = path.parse(fullPath).root;
  if (!root) throw new Error(`Remote slot path must be absolute: ${fullPath}`);
  return { root, relPath: path.relative(root, fullPath) };
}
