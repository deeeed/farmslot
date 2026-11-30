#!/usr/bin/env node
// copy-dist-assets: copy a package's non-TypeScript runtime files from src/ into its build output
// at the same relative path, so code that reads or imports them next to itself
// (`new URL('./x.py', import.meta.url)`, `import './x.cjs'`) finds them under dist/ as under src/.
// tsc emits only what it compiles. Test fixtures (`__fixtures__/`) and test files are not copied.
//
// Usage: node scripts/copy-dist-assets.mjs [<packageDir> [<outDir>]]  (defaults: cwd, dist)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const compiled = (name) => /\.tsx?$/.test(name) && !/\.d\.[cm]ts$/.test(name);
const testOnly = (name) => /\.(test|live)\./.test(name);

/** Copy the runtime assets of `packageDir`/src into `outDir` (relative to packageDir); returns them. */
export function copyDistAssets(packageDir, outDir = 'dist') {
  const src = path.join(packageDir, 'src');
  const out = path.resolve(packageDir, outDir);
  const copied = [];
  const walk = (relative) => {
    for (const entry of fs.readdirSync(path.join(src, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__fixtures__') walk(child);
        continue;
      }
      if (!entry.isFile() || compiled(entry.name) || testOnly(entry.name)) continue;
      fs.mkdirSync(path.join(out, relative), { recursive: true });
      fs.copyFileSync(path.join(src, child), path.join(out, child));
      copied.push(child);
    }
  };
  if (fs.existsSync(src)) walk('');
  return copied.sort();
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [packageDir = process.cwd(), outDir = 'dist'] = process.argv.slice(2);
  copyDistAssets(path.resolve(packageDir), outDir);
}
