const path = require('node:path');
const { pathToFileURL } = require('node:url');

/**
 * electron-builder beforeBuild hook.
 *
 * Returning `false` tells electron-builder that node_modules are handled
 * externally, preventing YarnBerryNodeModulesCollector from walking unrelated
 * monorepo workspaces (e.g. `apps/companion/ios/Pods`).
 */
module.exports = async function beforeBuild(context) {
  const appDir = context?.appDir || path.resolve(__dirname, '..');
  const stageModuleUrl = pathToFileURL(path.resolve(__dirname, '../scripts/stage-deps.mjs')).href;
  const { stageRuntimeDeps } = await import(stageModuleUrl);
  stageRuntimeDeps(appDir);
  return false;
};
