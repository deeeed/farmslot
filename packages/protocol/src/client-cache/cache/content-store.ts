import {
  resourceBudgetEvictions,
  resourceContentWithinLimits,
  verifyResourceContent,
  verifyResourceContentInSlices,
} from '../content.js';
import type { ContentKey, ResourceStore, StoredResourceContent } from '../store.js';
import type {
  ResourceContentInput,
  ResourceContentRetain,
  ResourceContentWriteToken,
} from '../types.js';
import { workspaceRetentionMembership } from '../workspace-retention.js';

import type { ResidentContentCache } from './resident-content.js';
import type { StoreLifecycleController } from './store-lifecycle.js';
import { type CacheState, contentKey, DEFAULT_CONTENT_BUDGET_BYTES } from './types.js';

export interface ContentStoreController {
  readStoredContent<T>(
    read: (target: ResourceStore) => Promise<T | undefined>,
    open?: (target: ResourceStore, value: T) => Promise<void>,
  ): Promise<T | undefined>;
  hasContent(key: ContentKey): Promise<boolean>;
  readContent(key: ContentKey): Promise<Uint8Array | undefined>;
  openContent(key: ContentKey): Promise<Uint8Array | undefined>;
  forgetContent(key: ContentKey): Promise<void>;
  peekContentByAlias(alias: string): Uint8Array | undefined;
  readContentByAlias(alias: string): Promise<Uint8Array | undefined>;
  openContentByAlias(alias: string): Promise<Uint8Array | undefined>;
  storeContent(input: ResourceContentInput): Promise<boolean>;
  retainContent(key: ContentKey, retain: ResourceContentRetain): Promise<boolean>;
  contentWriteToken(): ResourceContentWriteToken;
}

interface ContentStoreContext {
  state: CacheState;
  resident: ResidentContentCache;
  lifecycle: StoreLifecycleController;
}

/** Content reads follow hydration's owner and incarnation fences; offline reads are allowed. */
async function readStoredContentImpl<T>(
  ctx: ContentStoreContext,
  read: (target: ResourceStore) => Promise<T | undefined>,
  open?: (target: ResourceStore, value: T) => Promise<void>,
): Promise<T | undefined> {
  const { state, lifecycle } = ctx;
  const ownerVersion = state.hydrationOwnerVersion;
  await state.barrier;
  const readingStore = state.store;
  const incarnation = state.storeVersion;
  const current = () =>
    !state.disposed &&
    ownerVersion === state.hydrationOwnerVersion &&
    incarnation === state.storeVersion &&
    readingStore === state.store &&
    !readingStore.deleted;
  if (!current()) return undefined;
  const value = await read(readingStore).catch(async (error: unknown) => {
    await lifecycle.recoverStore(error, readingStore);
    return undefined;
  });
  if (value === undefined || !current()) return undefined;
  if (open) await lifecycle.updateStore(readingStore, current, () => open(readingStore, value));
  return current() ? value : undefined;
}

async function readContentBytesImpl(
  ctx: ContentStoreContext,
  lookup: (target: ResourceStore) => Promise<StoredResourceContent | undefined>,
  open: boolean,
): Promise<Uint8Array | undefined> {
  const saved = await readStoredContentImpl(
    ctx,
    lookup,
    open
      ? (target, { kind, id }) => target.touchContent({ kind, id }, Date.now(), 'opened')
      : undefined,
  );
  return saved?.data;
}

async function readAliasedContentImpl(
  ctx: ContentStoreContext,
  alias: string,
  open: boolean,
): Promise<Uint8Array | undefined> {
  const { state, resident } = ctx;
  const version = resident.getVersion();
  const owner = state.hydrationOwnerVersion;
  await state.barrier;
  if (owner !== state.hydrationOwnerVersion || state.disposed) return undefined;
  const incarnation = state.storeVersion;
  const saved = await readStoredContentImpl(
    ctx,
    (target) => target.getContentByAlias(alias),
    open
      ? (target, { kind, id }) => target.touchContent({ kind, id }, Date.now(), 'opened')
      : undefined,
  );
  if (
    version !== resident.getVersion() ||
    owner !== state.hydrationOwnerVersion ||
    incarnation !== state.storeVersion ||
    state.disposed
  ) {
    return undefined;
  }
  if (saved) resident.remember(alias, saved, saved.data);
  return saved?.data;
}

/** Content writes accept only the current connection's owner, from the token's fetch onward. */
async function writeContentImpl(
  ctx: ContentStoreContext,
  token: ResourceContentWriteToken | undefined,
  write: (target: ResourceStore, current: () => boolean) => Promise<boolean>,
): Promise<boolean> {
  const { state, lifecycle } = ctx;
  if (state.disposed || !state.connection.connected) return false;
  const ownerVersion = token?.ownerVersion ?? state.hydrationOwnerVersion;
  const connectionId = token?.connectionId ?? state.connection.id;
  await state.barrier;
  const writingStore = state.store;
  const incarnation = token?.storeVersion ?? state.storeVersion;
  const current = () =>
    !state.disposed &&
    state.connection.connected &&
    state.connection.id === connectionId &&
    ownerVersion === state.hydrationOwnerVersion &&
    incarnation === state.storeVersion &&
    writingStore === state.store &&
    !writingStore.deleted;
  let written = false;
  await lifecycle.updateStore(writingStore, current, async () => {
    written = (await write(writingStore, current)) && current();
  });
  return written;
}

function makeContentWriteToken(state: CacheState): ResourceContentWriteToken {
  return {
    connectionId: state.connection.id,
    ownerVersion: state.hydrationOwnerVersion,
    storeVersion: state.storeVersion,
  };
}

async function admitNewContent(
  ctx: ContentStoreContext,
  target: ResourceStore,
  key: ContentKey,
  input: ResourceContentInput,
  accessedAt: number,
  current: () => boolean,
): Promise<boolean> {
  const { data, origin, cohort } = input;
  const budget = ctx.state.options.contentBudgetBytes ?? DEFAULT_CONTENT_BUDGET_BYTES;
  // Fast path: skip full-table scans when total stored bytes plus incoming fit within the limit.
  const totals = await target.byteTotals();
  if (!current()) return false;
  const limit = origin === 'prefetch' ? budget / 2 : budget;
  if (totals.content + totals.queries + data.byteLength <= limit) {
    await target.putContent({ ...key, data, bytes: data.byteLength, origin, cohort, accessedAt });
    return true;
  }
  const existingContent = await target.listContent();
  if (!current()) return false;
  const existingQueries = await target.listQueries();
  if (!current()) return false;
  const victims = resourceBudgetEvictions(
    { bytes: data.byteLength, origin, cohort },
    existingContent,
    existingQueries.filter((row) => workspaceRetentionMembership(row.id) !== undefined),
    budget,
  );
  if (!victims || !current()) return false;
  for (const id of victims.queries) {
    await target.deleteQuery(id);
    if (!current()) return false;
  }
  for (const victim of victims.content) {
    await ctx.resident.removeStoredContent(target, victim);
    if (!current()) return false;
  }
  await target.putContent({ ...key, data, bytes: data.byteLength, origin, cohort, accessedAt });
  return true;
}

/** Stores verified bytes within the caps and the shared budget. */
async function storeContentImpl(
  ctx: ContentStoreContext,
  input: ResourceContentInput,
): Promise<boolean> {
  const key = contentKey(input.key);
  const { data, origin, cohort } = input;
  // Prefetch verifies between frames, so the write still answers to the owner it was asked under.
  const token = input.token ?? makeContentWriteToken(ctx.state);
  if (!resourceContentWithinLimits(key, data)) return false;
  // Prefetch is background work; content a person opened is on their critical path and
  // verifies at once, as before.
  const verified =
    origin === 'prefetch'
      ? await verifyResourceContentInSlices(key, data, input.untrackedFiles)
      : verifyResourceContent(key, data, input.untrackedFiles);
  if (!verified) return false;
  return writeContentImpl(ctx, token, async (target, current) => {
    const accessedAt = Date.now();
    if (await target.hasContent(key)) {
      // The same identity holds the same bytes; keep the stronger origin and cohort.
      if (!current()) return false;
      await target.retainContent(key, accessedAt, { origin, cohort });
    } else if (!(await admitNewContent(ctx, target, key, input, accessedAt, current))) {
      return false;
    }
    if (input.alias !== undefined && current()) {
      await target.putContentAlias(input.alias, key);
      if (current()) ctx.resident.remember(input.alias, key, data);
    }
    return true;
  });
}

export function createContentStore(
  state: CacheState,
  resident: ResidentContentCache,
  lifecycle: StoreLifecycleController,
): ContentStoreController {
  const ctx: ContentStoreContext = { state, resident, lifecycle };
  return {
    readStoredContent: (read, open) => readStoredContentImpl(ctx, read, open),
    hasContent: async (key) =>
      (await readStoredContentImpl(ctx, (target) => target.hasContent(contentKey(key)))) ?? false,
    readContent: (key) =>
      readContentBytesImpl(ctx, (target) => target.getContent(contentKey(key)), false),
    openContent: (key) =>
      readContentBytesImpl(ctx, (target) => target.getContent(contentKey(key)), true),
    async forgetContent(key) {
      resident.forget(key);
      const target = state.store;
      const ownerVersion = state.hydrationOwnerVersion;
      await lifecycle.updateStore(
        target,
        () =>
          target === state.store && !target.deleted && ownerVersion === state.hydrationOwnerVersion,
        () => resident.removeStoredContent(target, contentKey(key)),
      );
    },
    peekContentByAlias: (alias) => resident.peek(alias),
    readContentByAlias: (alias) => readAliasedContentImpl(ctx, alias, false),
    openContentByAlias: (alias) => readAliasedContentImpl(ctx, alias, true),
    storeContent: (input) => storeContentImpl(ctx, input),
    retainContent(key, retain) {
      const held = contentKey(key);
      return writeContentImpl(ctx, retain.token, async (target, current) => {
        if (!(await target.hasContent(held)) || !current()) return false;
        await target.retainContent(held, Date.now(), {
          origin: retain.origin,
          cohort: retain.cohort,
        });
        return true;
      });
    },
    contentWriteToken: () => makeContentWriteToken(state),
  };
}
