'use strict';

const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  DEFAULT_RECIPE_ARTIFACT_DIRS,
  createRecipeArtifactBlockList,
  withFarmslotMetroConfig,
} = require('./artifact-blocklist.cjs');

function resolveExpoConfigLoader(projectRoot) {
  const requireFromProject = createRequire(path.join(projectRoot, 'package.json'));
  let requireUtilsPath;
  try {
    requireUtilsPath = requireFromProject.resolve('@expo/require-utils');
  } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
  const { loadModuleSync } = requireFromProject(requireUtilsPath);
  return typeof loadModuleSync === 'function' ? loadModuleSync : null;
}

async function loadProductConfig(configPath, baseConfig, projectRoot) {
  let loaded;
  const expoConfigLoader = resolveExpoConfigLoader(projectRoot);
  if (expoConfigLoader) {
    loaded = expoConfigLoader(configPath);
  } else {
    try {
      loaded = require(configPath);
    } catch (error) {
      if (error?.code !== 'ERR_REQUIRE_ESM') throw error;
      loaded = await import(pathToFileURL(configPath).href);
    }
  }

  const moduleValue = await loaded;
  const exported =
    moduleValue?.__esModule || moduleValue?.[Symbol.toStringTag] === 'Module'
      ? moduleValue.default
      : moduleValue;
  const config = await exported;
  return typeof config === 'function' ? config(baseConfig) : config;
}

async function harnessMetroConfig(baseConfig) {
  const projectRoot = path.resolve(process.env.RECIPE_RN_METRO_PROJECT_ROOT || process.cwd());
  const productConfigPath = path.resolve(
    process.env.RECIPE_RN_METRO_BASE_CONFIG || path.join(projectRoot, 'metro.config.js'),
  );
  if (productConfigPath === __filename) {
    throw new Error(
      'RECIPE_RN_METRO_BASE_CONFIG must reference the product Metro config, not the harness wrapper.',
    );
  }
  let productConfig = baseConfig;
  if (fs.existsSync(productConfigPath)) {
    productConfig = await loadProductConfig(productConfigPath, baseConfig, projectRoot);
  }

  // Inline environment values affect transformed JavaScript. Keep separate
  // cache generations for those inputs instead of deleting the shared cache.
  const envFingerprint = process.env.RECIPE_RN_METRO_ENV_FINGERPRINT;
  return withFarmslotMetroConfig(
    {
      ...productConfig,
      ...(envFingerprint
        ? { cacheVersion: `${productConfig.cacheVersion ?? ''}:mm-env:${envFingerprint}` }
        : {}),
      resolver: {
        ...productConfig.resolver,
        blockList: productConfig.resolver?.blockList ?? baseConfig.resolver?.blockList,
      },
    },
    { projectRoot },
  );
}

module.exports = harnessMetroConfig;
module.exports.DEFAULT_RECIPE_ARTIFACT_DIRS = DEFAULT_RECIPE_ARTIFACT_DIRS;
module.exports.createRecipeArtifactBlockList = createRecipeArtifactBlockList;
module.exports.loadProductConfig = loadProductConfig;
module.exports.withFarmslotMetroConfig = withFarmslotMetroConfig;
