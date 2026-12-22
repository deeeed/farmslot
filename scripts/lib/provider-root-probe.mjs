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

const absent = (error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
};

async function readManifest(dir) {
  const text = await readFile(path.join(dir, 'package.json'), 'utf8').catch(absent);
  return text ? JSON.parse(text) : null;
}

/** The nearest package.json above a file, as the recipe CLI finds the package that owns it. */
async function owningPackage(file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const manifest = await readManifest(dir);
    if (manifest) return { dir, manifest };
    if (dir === path.dirname(dir)) return null;
  }
}

/** Whether the named binary runs another copy of the provider; see `binMismatch` in the types. */
async function binMismatch({ bin, packages }, providerDir) {
  if (!bin) return null;
  const file = await realpath(expandHome(bin)).catch(absent);
  if (!file) return 'missing';
  const owner = await owningPackage(file);
  if (!owner || owner.dir === providerDir) return null;
  // A wrapper script of the operator's own belongs to no installed package: nothing to compare.
  const installed = owner.dir.split(path.sep).includes('node_modules');
  if (!installed && !packages.includes(owner.manifest.name)) return null;
  return `${owner.manifest.name}@${owner.manifest.version} at ${owner.dir}`;
}

/** A pool value wins, even a blank one; without one the node's own environment names the root. */
async function providerFact(provider) {
  const configured = provider.root ?? process.env[provider.env] ?? '';
  const missing = {
    root: configured,
    name: null,
    version: null,
    sourceCheckout: false,
    resolved: null,
    binMismatch: null,
  };
  if (!configured.trim()) return missing;
  const root = await realpath(expandHome(configured)).catch(absent);
  if (!root) return missing;
  const own = await readManifest(root);
  const require = createRequire(path.join(root, 'package.json'));
  let resolved = null;
  for (const specifier of specifiers(provider, own?.name)) {
    try {
      resolved = require.resolve(specifier);
      break;
    } catch (error) {
      // An absent or unexported candidate falls through to the next allowed package name.
      if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED')
        throw error;
    }
  }
  // What loads is the resolved file's package, which the root may only depend on.
  const { dir, manifest } = (resolved && (await owningPackage(resolved))) || {
    dir: root,
    manifest: own,
  };
  return {
    root: configured,
    name: typeof manifest?.name === 'string' ? manifest.name : null,
    version: typeof manifest?.version === 'string' ? manifest.version : null,
    // An installed package lives under node_modules; anything else is a checkout of its source.
    sourceCheckout: !dir.split(path.sep).includes('node_modules'),
    resolved,
    binMismatch: await binMismatch(provider, dir),
  };
}

export async function main(request) {
  return { facts: await Promise.all(request.providers.map(providerFact)) };
}
