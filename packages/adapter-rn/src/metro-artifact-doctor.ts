import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ExpoRecipeDoctorFinding } from './doctor.js';

interface ArtifactBlockListModule {
  DEFAULT_RECIPE_ARTIFACT_DIRS: readonly string[];
  findMonorepoRoot: (projectRoot: string) => string;
}

type ProbeResult = { unblocked: string[] } | { error: string };

const { DEFAULT_RECIPE_ARTIFACT_DIRS, findMonorepoRoot } = createRequire(import.meta.url)(
  '../metro/artifact-blocklist.cjs',
) as ArtifactBlockListModule;

const METRO_CONFIG_FILES = ['metro.config.js', 'metro.config.cjs', 'metro.config.mjs'];
const WATCHMAN_REQUIRED_DIRS = ['.task', 'temp', '.agent'];
const PROBE_SCRIPT = fileURLToPath(
  new URL('../metro/probe-artifact-blocklist.cjs', import.meta.url),
);
const PROBE_TIMEOUT_MS = 60_000;

/**
 * Recipe output is written while the app is running, so a Metro or Watchman root
 * that still sees it reloads the app mid-proof. Projects without a Metro config
 * file have nothing to check.
 */
export async function checkMetroArtifactIsolation(
  projectRoot: string,
): Promise<ExpoRecipeDoctorFinding[]> {
  const configFile = METRO_CONFIG_FILES.find((file) => existsSync(path.join(projectRoot, file)));
  if (!configFile) return [];
  // Node resolves `__dirname` in the config to the real path, so probe real paths too.
  const realProjectRoot = realpathSync(projectRoot);
  const repoRoot = findMonorepoRoot(realProjectRoot);
  return [
    ...(await checkMetroBlockList(realProjectRoot, repoRoot, configFile)),
    ...(await checkWatchmanConfig(repoRoot)),
  ];
}

async function checkMetroBlockList(
  projectRoot: string,
  repoRoot: string,
  configFile: string,
): Promise<ExpoRecipeDoctorFinding[]> {
  const result = await probeBlockList(projectRoot, path.join(projectRoot, configFile), [
    path.join(projectRoot, '.agent/recipe-runs/probe/trace.json'),
    path.join(repoRoot, '.task/probe/trace.json'),
    path.join(repoRoot, 'temp/probe/trace.json'),
  ]);
  if ('error' in result) {
    return [
      {
        severity: 'error',
        code: 'metro_config_load_failed',
        path: configFile,
        message: `Could not evaluate the Metro config to check its resolver.blockList: ${result.error}`,
      },
    ];
  }
  if (result.unblocked.length === 0) return [];
  return [
    {
      severity: 'error',
      code: 'metro_recipe_artifacts_unblocked',
      path: configFile,
      message: [
        `Metro resolver.blockList does not block recipe output, so recipe runs trigger Fast Refresh: ${result.unblocked.join(', ')}.`,
        `Wrap the config exported by ${configFile}, then restart Metro:`,
        ...wrapperSnippet(configFile),
      ].join('\n'),
    },
  ];
}

function wrapperSnippet(configFile: string): string[] {
  const specifier = '@farmslot/adapter-rn/metro/metro-config.cjs';
  if (configFile.endsWith('.mjs')) {
    return [
      `  import { withFarmslotMetroConfig } from '${specifier}';`,
      '  export default withFarmslotMetroConfig(config, { projectRoot: import.meta.dirname });',
    ];
  }
  return [
    `  const { withFarmslotMetroConfig } = require('${specifier}');`,
    '  module.exports = withFarmslotMetroConfig(config, { projectRoot: __dirname });',
  ];
}

async function checkWatchmanConfig(repoRoot: string): Promise<ExpoRecipeDoctorFinding[]> {
  const configPath = path.join(repoRoot, '.watchmanconfig');
  const problem = existsSync(configPath)
    ? watchmanConfigProblem(await readFile(configPath, 'utf-8'))
    : 'is missing';
  if (!problem) return [];
  return [
    {
      severity: 'error',
      code: 'watchman_recipe_artifacts_unignored',
      path: configPath,
      message: [
        `The root .watchmanconfig ${problem}, so Watchman reports recipe output as source changes.`,
        `Set ignore_dirs in ${configPath} (keep any entries it already has), then run \`watchman watch-del '${repoRoot}'\` and restart Metro:`,
        `  ${JSON.stringify({ ignore_dirs: DEFAULT_RECIPE_ARTIFACT_DIRS })}`,
      ].join('\n'),
    },
  ];
}

function watchmanConfigProblem(source: string): string | null {
  let ignored: unknown;
  try {
    ignored = (JSON.parse(source) as { ignore_dirs?: unknown } | null)?.ignore_dirs;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return `is not valid JSON (${error.message})`;
  }
  const entries: unknown[] = Array.isArray(ignored) ? ignored : [];
  const missing = WATCHMAN_REQUIRED_DIRS.filter((dir) => !entries.includes(dir));
  return missing.length > 0 ? `does not ignore ${missing.join(', ')}` : null;
}

function probeBlockList(
  projectRoot: string,
  configPath: string,
  probes: string[],
): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PROBE_SCRIPT, projectRoot, configPath, ...probes], {
      cwd: projectRoot,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      timeout: PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    let result: ProbeResult | undefined;
    let stderr = '';
    child.stderr?.setEncoding('utf-8').on('data', (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-2_000);
    });
    child.on('message', (message) => {
      result = message as ProbeResult;
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      resolve(
        result ?? {
          error: `config process exited without a result (${signal ?? `code ${code}`}) ${stderr.trim()}`,
        },
      );
    });
  });
}
