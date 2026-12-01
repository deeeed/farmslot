import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function gitOutput(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // Git metadata may be absent in exported source tarballs.
    return null;
  }
}

export function collectBuildInfo(
  appDir,
  now = new Date(),
  arch = process.env.FARMSLOT_DESKTOP_ARCH || null,
) {
  const resolvedAppDir = resolve(appDir);
  const pkg = JSON.parse(readFileSync(join(resolvedAppDir, 'package.json'), 'utf8'));
  const commitSha = gitOutput(resolvedAppDir, ['rev-parse', 'HEAD']) || 'unknown';
  const status = gitOutput(resolvedAppDir, ['status', '--porcelain']);
  const info = {
    version: typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0',
    commitSha,
    builtAt: now.toISOString(),
    dirty: status !== null ? status.length > 0 : false,
  };
  if (typeof arch === 'string' && arch.trim()) {
    info.arch = arch.trim();
  }
  return info;
}

export function writeBuildInfo(
  appDir,
  outputPath = join(resolve(appDir), 'ui-dist', 'build-info.json'),
) {
  const info = collectBuildInfo(appDir);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
  return info;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const outArg = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const info = writeBuildInfo(appDir, outArg);
  console.log(
    `Wrote build-info.json: v${info.version} (${info.commitSha.slice(0, 7)}${info.dirty ? '-dirty' : ''})`,
  );
}
