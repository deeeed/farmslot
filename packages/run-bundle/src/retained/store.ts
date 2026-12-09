import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { isRecord } from '@farmslot/protocol';
import { type FarmPaths, resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { excludeDirFromSpotlight } from '@farmslot/protocol/node/spotlight-exclude';

import { readOptional } from './io.js';
import { withBundleLock } from './locks.js';
import { finishRunBundleMigration, readMigration } from './migration-journal.js';
import {
  absoluteStoreRoot,
  assertStoreRootParent,
  runBundleRetentionSettings,
} from './settings.js';
import { hasCode, type RunBundleStore, STORE_LOCK } from './types.js';

export async function recoverRunBundleMigration(runsDir: string): Promise<void> {
  const journal = await readMigration(runsDir);
  if (journal?.phase !== 'verified') return;
  await withBundleLock(
    journal.store,
    STORE_LOCK,
    { label: 'bundle migration recovery' },
    async () => {
      const current = await readMigration(runsDir);
      if (current?.phase === 'verified') await finishRunBundleMigration(current);
    },
    false,
  );
}

async function createInitialStoreBinding(
  runsDir: string,
  bindingPath: string,
  configured: string | undefined,
  defaultRoot: string,
): Promise<string> {
  if (configured) await assertStoreRootParent(configured);
  const root = configured ?? defaultRoot;
  await mkdir(root, { recursive: true });
  let binding: RunBundleStore = {
    version: 1,
    id: randomUUID(),
    runsDir,
    root: await realpath(root),
  };
  // The root's owner marker is written before the local pairing. An interrupted first pairing
  // leaves a marker naming this Run store, which the next opener adopts; once paired, a root
  // without its marker is never given a new one.
  const firstOwner = path.join(binding.root, 'store.json');
  try {
    await writeFile(firstOwner, `${JSON.stringify(binding)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
    const existing: unknown = JSON.parse(await readFile(firstOwner, 'utf8'));
    if (
      isRecord(existing) &&
      existing.version === 1 &&
      typeof existing.id === 'string' &&
      existing.runsDir === runsDir &&
      existing.root === binding.root &&
      existing.tier === undefined
    )
      binding = { version: 1, id: existing.id, runsDir, root: binding.root };
  }
  const text = `${JSON.stringify(binding, null, 2)}\n`;
  try {
    await writeFile(bindingPath, text, { flag: 'wx', mode: 0o600 });
    return text;
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
    return readFile(bindingPath, 'utf8');
  }
}

async function verifyStoreOwnerMarker(
  binding: RunBundleStore,
  configured: string | undefined,
  defaultRoot: string,
  create: boolean | undefined,
): Promise<void> {
  const ownerPath = path.join(binding.root, 'store.json');
  let owner = await readOptional(ownerPath);
  // A configured root gets its marker only with its first pairing, above. An already-paired root
  // without one is a replacement disk mounted at the same path, never a new owner.
  if (
    !owner &&
    create &&
    !configured &&
    binding.root === (await realpath(configured ?? defaultRoot))
  ) {
    try {
      await writeFile(ownerPath, `${JSON.stringify(binding)}\n`, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
    owner = await readFile(ownerPath, 'utf8');
  }
  if (!owner || JSON.stringify(JSON.parse(owner)) !== JSON.stringify(binding))
    throw new Error('Run bundle root belongs to a different Run store.');
}

/** The Run store, rather than the caller's auth home, owns this durable pairing. */
export async function openRunBundleStore(input: {
  paths?: FarmPaths;
  runsDir: string;
  home: string;
  storeRoot?: string;
  create?: boolean;
}): Promise<RunBundleStore> {
  await mkdir(input.runsDir, { recursive: true });
  const runsDir = await realpath(input.runsDir);
  await recoverRunBundleMigration(runsDir);
  const configured =
    input.storeRoot === undefined
      ? runBundleRetentionSettings(input.home).storeRoot
      : absoluteStoreRoot(input.storeRoot);
  const defaultRoot = (input.paths ?? resolveFarmPaths({ role: 'node', home: input.home })).data
    .runBundles;
  const bindingPath = path.join(runsDir, 'bundle-store.json');
  let raw = await readOptional(bindingPath);
  if (!raw) {
    if (!input.create)
      throw new Error('Run bundle store pairing is missing; start the owning gateway.');
    raw = await createInitialStoreBinding(runsDir, bindingPath, configured, defaultRoot);
  }
  const binding: RunBundleStore = JSON.parse(raw);
  if (
    binding.version !== 1 ||
    !binding.id ||
    binding.runsDir !== runsDir ||
    !path.isAbsolute(binding.root)
  )
    throw new Error('Run bundle store pairing does not match the canonical Run store.');
  if (configured) {
    const expected = await realpath(configured);
    const actual = configured === binding.root ? expected : await realpath(binding.root);
    if (expected !== actual)
      throw new Error(
        'Run bundle store pairing does not match the configured root; use the migration command.',
      );
  }
  await verifyStoreOwnerMarker(binding, configured, defaultRoot, input.create);
  // Only mark during store initialization/creation, after ownership is verified,
  // so rejected opens never touch foreign storage and read-only pairing checks do no sync I/O.
  if (input.create) {
    excludeDirFromSpotlight(runsDir);
    excludeDirFromSpotlight(binding.root);
  }
  return binding;
}

/**
 * The hot local spool of the paired Run store. It never creates or repairs the pairing: a Run
 * store without `bundle-store.json` has no spool. Its `store.json` names the spool binding.
 */
export async function openRunBundleSpool(input: {
  runsDir: string;
  root: string;
  create?: boolean;
}): Promise<RunBundleStore> {
  const runsDir = await realpath(input.runsDir);
  const raw = await readOptional(path.join(runsDir, 'bundle-store.json'));
  if (!raw) throw new Error('Run bundle store pairing is missing; start the owning gateway.');
  const paired: RunBundleStore = JSON.parse(raw);
  if (paired.version !== 1 || !paired.id || paired.runsDir !== runsDir)
    throw new Error('Run bundle store pairing does not match the canonical Run store.');
  if (input.create) await mkdir(input.root, { recursive: true });
  else if (!existsSync(input.root))
    throw Object.assign(
      new Error(`Run bundle spool ${input.root} does not exist yet: nothing has been spooled.`),
      { code: 'ENOENT' },
    );
  const root = await realpath(input.root);
  if (root === paired.root) throw new Error('Run bundle spool cannot be the paired store root.');
  const binding: RunBundleStore = { version: 1, id: paired.id, runsDir, root, tier: 'spool' };
  const ownerPath = path.join(root, 'store.json');
  let owner = await readOptional(ownerPath);
  if (!owner && input.create) {
    try {
      await writeFile(ownerPath, `${JSON.stringify(binding)}\n`, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
    owner = await readFile(ownerPath, 'utf8');
  }
  if (!owner)
    throw Object.assign(new Error(`Run bundle spool ${root} has no store.json yet.`), {
      code: 'ENOENT',
    });
  if (JSON.stringify(JSON.parse(owner)) !== JSON.stringify(binding))
    throw new Error('Run bundle spool belongs to a different Run store.');
  if (input.create) excludeDirFromSpotlight(root);
  return binding;
}

export async function assertStorePairing(store: RunBundleStore): Promise<void> {
  if (store.tier === 'spool') {
    const spool = await openRunBundleSpool({ runsDir: store.runsDir, root: store.root });
    if (spool.id !== store.id) throw new Error('Run bundle store pairing changed.');
    return;
  }
  const binding = await openRunBundleStore({
    runsDir: store.runsDir,
    home: path.dirname(store.root),
    storeRoot: store.root,
  });
  if (binding.id !== store.id || binding.root !== store.root)
    throw new Error('Run bundle store pairing changed.');
}
