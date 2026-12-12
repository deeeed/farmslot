// Import first, for its side effect: this test file's gateway caches (`.farm-cache`, the pinned
// runner support among them) live in a private directory, never the checkout's shared one, which
// test files running in parallel and a gateway on this checkout also use.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

const directory = mkdtempSync(path.join(tmpdir(), 'farmslot-cache-'));
process.env.FARMSLOT_DIR = directory;
after(() => rmSync(directory, { recursive: true, force: true }));
