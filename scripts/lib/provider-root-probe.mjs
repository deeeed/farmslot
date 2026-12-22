// Read-only facts about the recipe provider roots a node's pool config names. Runs on the node as an
// inline program (services/gateway/src/host-services/node-program.ts), so it uses Node builtins only.
// Module resolution follows packages/recipe-cli/src/harness/provider-root.ts: a root that is itself
// one of the allowed packages resolves its own name first, then the declared package and its aliases.
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const expandHome = (value) =>
  value === '~' || value.startsWith('~/') ? path.join(os.homedir(), value.slice(1)) : value;

/** Specifiers for `module` under each allowed package name, the root's own name first. */
function specifiers({ module, packages }, ownName) {
  const [declared] = packages;
  if (module !== declared && !module.startsWith(`${declared}/`)) return [module];
  const subpath = module.slice(declared.length);
  const names = packages.includes(ownName) ? [ownName, ...packages] : packages;
  return [...new Set(names.map((name) => `${name}${subpath}`))];
}

async function providerFact(provider) {
  const root = expandHome(provider.root);
  const realRoot = await realpath(root).catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (!realRoot)
    return {
      root: provider.root,
      name: null,
      version: null,
      sourceCheckout: false,
      resolved: null,
    };
  const manifest = await readFile(path.join(realRoot, 'package.json'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  const { name = null, version = null } = manifest ? JSON.parse(manifest) : {};
  const require = createRequire(path.join(realRoot, 'package.json'));
  let resolved = null;
  for (const specifier of specifiers(provider, name)) {
    try {
      resolved = require.resolve(specifier);
      break;
    } catch (error) {
      // An absent or unexported candidate falls through to the next allowed package name.
      if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED')
        throw error;
    }
  }
  return {
    root: provider.root,
    name: typeof name === 'string' ? name : null,
    version: typeof version === 'string' ? version : null,
    // An installed package lives under node_modules; anything else is a checkout of its source.
    sourceCheckout: !realRoot.split(path.sep).includes('node_modules'),
    resolved,
  };
}

export async function main(request) {
  const facts = await Promise.all(request.providers.map(providerFact));
  return Object.fromEntries(request.providers.map(({ env }, index) => [env, facts[index]]));
}
