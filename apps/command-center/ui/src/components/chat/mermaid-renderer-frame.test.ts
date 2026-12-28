import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

// The render frame is a second bundle built beside the app. One import of a shared app module
// once put the highlighter, every Shiki grammar and the protocol package in it: 3,390 modules, and
// the production build ran out of memory on a 2 GB heap.
test('the Mermaid render frame bundles only its own leaf modules and theme tokens', async () => {
  const { metafile } = await build({
    entryPoints: [fileURLToPath(new URL('./mermaid-renderer-frame.ts', import.meta.url))],
    absWorkingDir: fileURLToPath(new URL('../..', import.meta.url)),
    bundle: true,
    format: 'esm',
    metafile: true,
    packages: 'external',
    write: false,
  });
  const own = Object.keys(metafile.inputs).filter((file) => !file.includes('packages/theme/src/'));
  assert.deepEqual(own.sort(), [
    'components/chat/mermaid-renderer-frame.ts',
    'components/chat/mermaid-sandbox.ts',
    'styles/theme-tokens.ts',
    'utils/capped-map.ts',
    'utils/safe-html.ts',
  ]);
  const external = Object.values(metafile.inputs)
    .flatMap((input) => input.imports)
    .filter((entry) => entry.external)
    .map((entry) => entry.path);
  assert.deepEqual([...new Set(external)].sort(), [
    'dompurify',
    'lit/directives/unsafe-html.js',
    'mermaid',
  ]);
});
