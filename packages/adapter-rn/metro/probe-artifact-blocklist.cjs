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
  const patterns = (Array.isArray(blockList) ? blockList : [blockList]).map(
    // Drop stateful flags so each probe is an independent test.
    (pattern) => new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')),
  );
  return probes.filter((probe) => !patterns.some((pattern) => pattern.test(probe)));
}

const [projectRoot, configPath, ...probes] = process.argv.slice(2);
unblockedPaths(projectRoot, configPath, probes)
  .then(
    (unblocked) => ({ unblocked }),
    (error) => ({ error: error instanceof Error ? error.message : String(error) }),
  )
  .then((result) => process.send(result, () => process.exit(0)));
