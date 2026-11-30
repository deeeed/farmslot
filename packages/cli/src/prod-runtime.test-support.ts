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
  mkdirSync(join(root, 'packages'));
  for (const service of ['gateway', 'node'] as const) {
    write(
      `services/${service}/package.json`,
      JSON.stringify({ name: `@farmslot/${service}`, scripts: { build: 'tsc --project x.json' } }),
    );
    write(`services/${service}/src/index.ts`, `export const service = '${service}';\n`);
  }
  write('apps/command-center/ui/src/main.ts', 'export {};\n');
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(root, 'apps/command-center/ui/src/main.ts'), past, past);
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
    },
    touch(relative) {
      const future = new Date(Date.now() + 60_000);
      utimesSync(join(root, relative), future, future);
    },
  };
}
