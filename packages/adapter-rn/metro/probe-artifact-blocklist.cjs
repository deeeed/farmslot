'use strict';

// Child process of the adapter doctor: evaluates the project's Metro config and
// reports over IPC which probe paths its blockList leaves visible. A separate
// process keeps config side effects, stdout and module caches out of the doctor.
const { createRequire } = require('node:module');
const path = require('node:path');

const { loadProductConfig } = require('./metro-config.cjs');

async function metroDefaults(projectRoot) {
  const requireFromProject = createRequire(path.join(projectRoot, 'package.json'));
  let metroConfig;
  try {
    metroConfig = requireFromProject('metro-config');
  } catch (error) {
    // Only function-style configs read the defaults; without metro-config they get a bare base.
    if (error?.code !== 'MODULE_NOT_FOUND') throw error;
    return { projectRoot, resolver: {}, watchFolders: [] };
  }
  return metroConfig.getDefaultConfig(projectRoot);
}

async function unblockedPaths(projectRoot, configPath, probes) {
  const config = await loadProductConfig(configPath, await metroDefaults(projectRoot), projectRoot);
  const blockList = config?.resolver?.blockList ?? [];
  const patterns = Array.isArray(blockList) ? blockList : [blockList];
  const flags = patterns[0]?.flags ?? '';
  if (patterns.some((pattern) => pattern.flags !== flags)) {
    throw new Error('resolver.blockList patterns have different flags, which Metro refuses.');
  }
  if (patterns.length === 0) return probes;
  // Combined and reused as Metro does it; the second test exposes stateful `g`/`y` patterns.
  const combined = new RegExp(patterns.map(({ source }) => `(${source})`).join('|'), flags);
  return probes.filter((probe) => !(combined.test(probe) && combined.test(probe)));
}

const [projectRoot, configPath, ...probes] = process.argv.slice(2);
unblockedPaths(projectRoot, configPath, probes)
  .then(
    (unblocked) => ({ unblocked }),
    (error) => ({ error: error instanceof Error ? error.message : String(error) }),
  )
  .then((result) => process.send(result, () => process.exit(0)));
