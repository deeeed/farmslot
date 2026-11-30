import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

import {
  BUILD_HASH_FILE,
  inputHash,
  workspacePackages,
} from '../../../scripts/build-dist-atomic.mjs';

import type { ProdService } from './prod-runtime.js';

export interface FixtureCheckout {
  root: string;
  write(relative: string, content: string): void;
  /** Give `service` a dist/ built from its current sources (as build-dist-atomic records it). */
  build(service: ProdService): void;
  /** Build the Command Center UI, newer than its sources. */
  buildUi(): void;
  /** Touch a source file so it is newer than every build output. */
  touch(relative: string): void;
}

/** A minimal checkout: services/{gateway,node} and the Command Center UI, nothing built. */
export function fixtureCheckout(t: TestContext): FixtureCheckout {
  const root = mkdtempSync(join(tmpdir(), 'prod-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (relative: string, content: string) => {
    mkdirSync(dirname(join(root, relative)), { recursive: true });
    writeFileSync(join(root, relative), content);
  };
  for (const service of ['gateway', 'node'] as const) {
    write(
      `services/${service}/package.json`,
      JSON.stringify({ name: `@farmslot/${service}`, scripts: { build: 'tsc --project x.json' } }),
    );
    write(`services/${service}/src/index.ts`, `export const service = '${service}';\n`);
  }
  // The UI builds from its own sources and a sibling workspace package's (as Vite aliases them).
  write(
    'apps/command-center/ui/package.json',
    JSON.stringify({
      name: '@farmslot/command-center-ui',
      dependencies: { '@farmslot/theme': 'workspace:*' },
    }),
  );
  write('apps/command-center/ui/src/main.ts', 'export {};\n');
  write('packages/theme/package.json', JSON.stringify({ name: '@farmslot/theme' }));
  write('packages/theme/src/index.ts', 'export const accent = "#6366f1";\n');
  // Each build or touch lands a step after the previous one, so the order of events is the
  // order of modification times.
  let step = 0;
  const later = () => new Date(Date.now() + (step += 60_000));
  const past = new Date(Date.now() - 60_000);
  for (const file of [
    'apps/command-center/ui/package.json',
    'apps/command-center/ui/src/main.ts',
    'packages/theme/package.json',
    'packages/theme/src/index.ts',
  ])
    utimesSync(join(root, file), past, past);
  return {
    root,
    write,
    build(service) {
      write(`services/${service}/dist/index.js`, 'export {};\n');
      const hash = inputHash(root, `@farmslot/${service}`, workspacePackages(root));
      write(`services/${service}/dist/${BUILD_HASH_FILE}`, `${hash}\n`);
    },
    buildUi() {
      write('apps/command-center/ui/dist/index.html', '<title>Farmslot Command Center</title>\n');
      const at = later();
      utimesSync(join(root, 'apps/command-center/ui/dist/index.html'), at, at);
    },
    touch(relative) {
      const at = later();
      utimesSync(join(root, relative), at, at);
    },
  };
}
