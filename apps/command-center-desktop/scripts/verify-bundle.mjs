import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE_KEYS = ['NSScreenCaptureDescription', 'NSAccessibilityUsageDescription'];

export function bundledHelperPath(app) {
  return join(app, 'Contents/Helpers/capture-helper');
}

/** Check what every macOS package must contain, signed or not. Returns the helper's version. */
export function verifyBundle(app, run = execFileSync) {
  const helper = bundledHelperPath(app);
  const mode = (statSync(helper).mode & 0o7777).toString(8);
  if (mode !== '755') throw new Error(`${helper} has mode ${mode}, expected 755.`);
  const { version } = JSON.parse(run(helper, ['version'], { encoding: 'utf8' }));
  if (!version) throw new Error(`${helper} did not print its version.`);
  const plist = join(app, 'Contents/Info.plist');
  for (const key of USAGE_KEYS) {
    const value = run('plutil', ['-extract', key, 'raw', '-o', '-', plist], { encoding: 'utf8' });
    if (!value.trim()) throw new Error(`${plist} has an empty ${key}.`);
  }
  return version;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = resolve(process.argv[2] ?? 'release/mac-arm64/Farmslot.app');
  console.log(`${app} bundles capture-helper ${verifyBundle(app)}`);
}
