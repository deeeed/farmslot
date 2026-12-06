import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';

import { CONTENT_SECURITY_POLICY } from './security.mjs';

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

async function validateUiRoot(directory) {
  const resolvedRoot = await realpath(directory);
  const indexCandidate = resolve(resolvedRoot, 'index.html');
  const linkStat = await lstat(indexCandidate);
  if (linkStat.isSymbolicLink()) {
    throw new Error('UI root index.html must not be a symlink.');
  }
  const realIndex = await realpath(indexCandidate);
  if (!realIndex.startsWith(`${resolvedRoot}${sep}`)) {
    throw new Error('UI root index.html escapes UI directory.');
  }
  const fileStat = await stat(realIndex);
  if (!fileStat.isFile()) {
    throw new Error('UI root index.html must be a regular file.');
  }
  return resolvedRoot;
}

export async function startUiServer(
  uiDirectory,
  settingsDirectory,
  userDataDirectory,
  getContentSecurityPolicy = () => CONTENT_SECURITY_POLICY,
) {
  const portFile = userDataDirectory ? join(userDataDirectory, 'ui-port.json') : null;
  let port = 0;
  if (portFile) {
    try {
      port = JSON.parse(await readFile(portFile, 'utf8'));
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error(
          'Invalid saved desktop port. Restore ui-port.json from your profile backup.',
        );
      }
    } catch (error) {
      // First launch allocates a port. Existing profiles must retain their storage origin.
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const bakedUiRoot = await realpath(uiDirectory);
  let activeUiRoot = bakedUiRoot;
  let uiRootEpoch = 0;
  const settingsRoot = await realpath(settingsDirectory);
  let origin;

  async function resolveCurrentUiRoot() {
    if (activeUiRoot === bakedUiRoot) return bakedUiRoot;
    const candidate = activeUiRoot;
    try {
      await validateUiRoot(candidate);
      return activeUiRoot;
    } catch {
      // Fall back automatically to the baked UI if the cached directory disappears or corrupts.
      // Never bump uiRootEpoch here so concurrent setUiRoot() transitions are unaffected.
      if (activeUiRoot === candidate) {
        activeUiRoot = bakedUiRoot;
      }
      return activeUiRoot;
    }
  }

  async function setUiRoot(nextDirectory, options = {}) {
    const { isCurrent = null } = options;
    if (typeof isCurrent === 'function' && !isCurrent()) {
      return false;
    }
    const requestEpoch = ++uiRootEpoch;
    if (nextDirectory == null) {
      activeUiRoot = bakedUiRoot;
      return true;
    }
    const resolved = await validateUiRoot(nextDirectory);
    if (requestEpoch !== uiRootEpoch || (typeof isCurrent === 'function' && !isCurrent())) {
      // Superseded by a newer setUiRoot/reset call while validating; never revert activeUiRoot.
      return false;
    }
    activeUiRoot = resolved;
    return true;
  }

  const server = createServer(async (request, response) => {
    const requestPath = (request.url ?? '').split('?')[0];
    response.setHeader('Content-Security-Policy', getContentSecurityPolicy(requestPath));
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    const finish = (status, message) => {
      response.writeHead(status);
      response.end(message);
    };
    if (request.headers.host !== new URL(origin).host) return finish(403, 'Forbidden host');
    if (!['GET', 'HEAD'].includes(request.method)) return finish(405, 'Method not allowed');
    try {
      const rawPath = decodeURIComponent((request.url ?? '').split('?')[0]);
      if (
        !rawPath.startsWith('/') ||
        rawPath.includes('\\') ||
        rawPath.includes('\0') ||
        rawPath.split('/').some((part) => part === '..' || part === '.')
      ) {
        return finish(400, 'Invalid path');
      }
      let root;
      let relative;
      if (rawPath === '/settings') {
        root = settingsRoot;
        relative = 'index.html';
      } else if (['/settings.js', '/settings.css'].includes(rawPath)) {
        root = settingsRoot;
        relative = rawPath.slice(1);
      } else if (rawPath.startsWith('/cc/')) {
        root = await resolveCurrentUiRoot();
        relative = rawPath.slice(4) || 'index.html';
      } else if (rawPath.startsWith('/assets/') && rawPath.length > '/assets/'.length) {
        // Synced gateway bundles may be built with base '/' (referencing /assets/*).
        // Serving /assets/* strictly from activeUiRoot/assets preserves the /cc/ document origin.
        const uiRoot = await resolveCurrentUiRoot();
        root = await realpath(resolve(uiRoot, 'assets'));
        if (!root.startsWith(`${uiRoot}${sep}`)) return finish(403, 'Forbidden path');
        relative = rawPath.slice('/assets/'.length);
      } else {
        return finish(404, 'Not found');
      }
      const file = await realpath(resolve(root, relative));
      if (!file.startsWith(`${root}${sep}`)) return finish(403, 'Forbidden path');
      const body = await readFile(file);
      response.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream');
      response.writeHead(200);
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch (error) {
      if (error instanceof URIError) return finish(400, 'Invalid path');
      if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) return finish(404, 'Not found');
      console.error('Desktop asset request failed:', error);
      finish(500, 'Could not load application assets');
    }
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', (error) =>
      reject(
        error.code === 'EADDRINUSE'
          ? new Error(
              `Farmslot's saved desktop port ${port} is in use. Close the process using it and reopen Farmslot.`,
              { cause: error },
            )
          : error,
      ),
    );
    server.listen(port, '127.0.0.1', resolveListen);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  if (portFile && port === 0) {
    try {
      await mkdir(userDataDirectory, { recursive: true, mode: 0o700 });
      await writeFile(portFile, JSON.stringify(server.address().port), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      // Never expose a window with an origin that could not be persisted.
      server.close();
      throw error;
    }
  }
  return {
    origin,
    bakedUiRoot,
    getUiRoot: () => activeUiRoot,
    setUiRoot,
    close: () =>
      new Promise((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
        server.closeAllConnections();
      }),
  };
}
