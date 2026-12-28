import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const SWIFT_BUILD = ['build', '-c', 'release', '--arch', 'arm64', '--arch', 'x86_64'];

/**
 * Build capture-helper from this checkout and stage it for `Contents/Helpers`.
 *
 * It does not refresh `packages/capture-helper/native`: a gateway on this machine may be running
 * that copy, and signing it again would drop its Screen Recording grant.
 */
export function stageCaptureHelper(appDir, run = execFileSync) {
  const helperRoot = resolve(appDir, '../../packages/capture-helper');
  const staged = join(resolve(appDir), 'staged-helpers', 'capture-helper');
  rmSync(dirname(staged), { recursive: true, force: true });
  mkdirSync(dirname(staged), { recursive: true });

  run('swift', SWIFT_BUILD, { cwd: helperRoot, stdio: 'inherit' });
  const binDir = run('swift', [...SWIFT_BUILD, '--show-bin-path'], {
    cwd: helperRoot,
    encoding: 'utf8',
  }).trim();
  copyFileSync(join(binDir, 'capture-helper'), staged);
  chmodSync(staged, 0o755);
  // Ad-hoc, so the helper also runs in unsigned builds. Signing the app replaces this signature.
  run('bash', [join(helperRoot, 'scripts/sign-macos-binary.sh'), staged], {
    stdio: 'inherit',
    env: { ...process.env, CAPTURE_HELPER_CODESIGN_IDENTITY: '-' },
  });
  return staged;
}
