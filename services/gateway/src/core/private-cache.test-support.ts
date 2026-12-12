// Import first, for its side effect: this test file's gateway caches (the pinned runner support
// among them) live in a private directory, never one that parallel test files or a running gateway
// use. A legacy farm keeps its cache under FARMSLOT_DIR; a layout-2 farm keeps it under its home.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

const directory = mkdtempSync(path.join(tmpdir(), 'farmslot-cache-'));
process.env.FARMSLOT_DIR = directory;
process.env.FARMSLOT_HOME = path.join(directory, 'home');
const { cache } = currentFarmPaths('gateway').state;
assert.ok(cache.startsWith(directory + path.sep), `Test cache is not private: ${cache}`);
after(() => rmSync(directory, { recursive: true, force: true }));
