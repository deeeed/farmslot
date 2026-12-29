/**
 * Import before the code under test in every paths-migrate test; it reads the home when called. `MigrationOptions.userHome` does not cover every legacy
 * path: node support, the browser cache and the default farm home come from `os.homedir()`, so a
 * migration under test would move the caller's own `~/farmslot-node/support` and `~/.cache/farmslot`,
 * and leave them moved if it were killed. The whole process, and each child that inherits its
 * environment, gets an empty home instead. Nothing has to be put back, so a kill leaves only a
 * temporary directory.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

export const testHome = realpathSync(mkdtempSync(path.join(tmpdir(), 'farm-migrate-home-')));
process.on('exit', () => rmSync(testHome, { recursive: true, force: true }));

for (const name of Object.keys(process.env))
  if (/^(?:FARMSLOT_|XDG_|CANARY_HOME$|RECIPE_HARNESS_BROWSER_CACHE$)/u.test(name))
    delete process.env[name];
process.env.HOME = testHome;
process.env.FARMSLOT_HOME = path.join(testHome, '.farmslot');
process.env.CANARY_HOME = path.join(testHome, 'farmslot-canary');
process.env.XDG_CACHE_HOME = path.join(testHome, '.cache');

/** Fail before a fixture plans anything if this process can still reach a real home. */
export function assertIsolatedHome(): void {
  if (homedir() !== testHome)
    throw new Error(`paths-migrate tests need their temporary home, not ${homedir()}`);
}
