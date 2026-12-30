import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import type { Plugin } from 'vite';

/**
 * Serves TinyASR's two WebAssembly files from this app instead of the package's default CDN. The
 * engine picks one by name, so the directory carries the content hash: the files stay under
 * `assets/`, where the gateway sends `immutable` and the shell worker caches them.
 */
export function tinyAsrWasm(): Plugin {
  // The package exports only its entry and package.json, so the files are found beside the latter.
  const packageDir = path.dirname(
    createRequire(import.meta.url).resolve('@siteed/tinyasr.rn/package.json'),
  );
  const wasmDir = path.join(packageDir, 'prebuilt/web');
  const files = new Map(
    readdirSync(wasmDir)
      .filter((name) => name.endsWith('.wasm'))
      .sort()
      .map((name) => [name, path.join(wasmDir, name)]),
  );
  const hash = createHash('sha256');
  for (const file of files.values()) hash.update(readFileSync(file));
  const directory = `assets/tinyasr-${hash.digest('hex').slice(0, 12)}`;
  return {
    name: 'tinyasr-wasm',
    config: () => ({ define: { __FARMSLOT_TINYASR_WASM_DIR__: JSON.stringify(directory) } }),
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const [url] = (request.url ?? '').split('?');
        const file = url.includes(`/${directory}/`) && files.get(path.posix.basename(url));
        if (!file) return next();
        response.setHeader('Content-Type', 'application/wasm');
        createReadStream(file).on('error', next).pipe(response);
      });
    },
    generateBundle() {
      // The compiled engine is a copy of Apache-2.0 and MIT code, so its notices ship with it.
      const licenses = readdirSync(path.join(packageDir, 'licenses')).map(
        (name) => [name, path.join(packageDir, 'licenses', name)] as const,
      );
      const notices = path.join(packageDir, 'THIRD_PARTY_NOTICES.md');
      for (const [name, file] of [...files, ...licenses, ['THIRD_PARTY_NOTICES.md', notices]])
        this.emitFile({
          type: 'asset',
          fileName: `${directory}/${name}`,
          source: readFileSync(file),
        });
    },
  };
}
