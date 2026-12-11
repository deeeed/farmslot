/** Private node transport metadata. Never contains session IDs, paths or account data. */
export interface NativeSourceReceipt {
  version: 1;
  nodeId: string;
  ownerId: string;
  incarnation: string;
  revision: number;
  ready: boolean;
  error?: 'SOURCE_UNAVAILABLE';
  changed?: ('native-session' | 'profiles')[];
}

export class NativeSourceUnavailable extends Error {
  readonly code = 'NATIVE_SOURCE_UNAVAILABLE';
  constructor(readonly reason = 'source-not-ready') {
    super('Native observation source unavailable. Retry after source recovery.');
  }
}

export class NativeSourceChanged extends Error {
  readonly code = 'RESOURCE_OBSERVATION_CHANGED';
  constructor() {
    super('Native history changed during this read. Refreshing history.');
  }
}

/** A healthy advancing source supersedes a page; lost admission remains an error. */
export function assertNativeSourceCurrent(
  before: NativeSourceReceipt,
  after: NativeSourceReceipt,
  reason: 'node-read' | 'gateway-read' | 'remote-envelope',
): void {
  if (sameNativeSource(before, after)) return;
  if (
    before.ready &&
    after.ready &&
    before.nodeId === after.nodeId &&
    before.ownerId === after.ownerId &&
    before.incarnation === after.incarnation &&
    after.revision > before.revision
  ) {
    console.info(
      '[native-observation]',
      JSON.stringify({
        code: 'RESOURCE_OBSERVATION_CHANGED',
        reason,
        nodeId: after.nodeId,
        beforeRevision: before.revision,
        afterRevision: after.revision,
      }),
    );
    throw new NativeSourceChanged();
  }
  const unavailable = new NativeSourceUnavailable(`${reason}-source-replaced-or-unavailable`);
  console.warn(
    '[native-observation]',
    JSON.stringify({ code: unavailable.code, reason: unavailable.reason, nodeId: after.nodeId }),
  );
  throw unavailable;
}

/** Marked reads observe sessions unless they read profiles. */
export function readsNativeSessions(method: string): boolean {
  return !method.startsWith('native.profile.');
}

/** The revision of `next`'s last session change, given the previous receipt and its own. */
export function nextSessionRevision(
  previous: { receipt: NativeSourceReceipt; sessionRevision: number } | undefined,
  next: NativeSourceReceipt,
): number {
  return !previous ||
    previous.receipt.incarnation !== next.incarnation ||
    !next.ready ||
    !next.changed ||
    next.changed.includes('native-session')
    ? next.revision
    : previous.sessionRevision;
}

/** A session read survives profiles-only advances on the same ready incarnation. `sessionRevision`
 * is the after side's last session change; any session change since `before` still rejects. */
export function assertNativeSessionsCurrent(
  before: NativeSourceReceipt,
  after: NativeSourceReceipt,
  sessionRevision: number,
  reason: 'node-read' | 'gateway-read' | 'remote-envelope',
): void {
  if (before.ready && after.ready && before.incarnation === after.incarnation) {
    if (sessionRevision <= before.revision) return;
  }
  assertNativeSourceCurrent(before, after, reason);
}

export function sameNativeSource(a: NativeSourceReceipt, b: NativeSourceReceipt): boolean {
  return (
    a.ready &&
    b.ready &&
    a.nodeId === b.nodeId &&
    a.ownerId === b.ownerId &&
    a.incarnation === b.incarnation &&
    a.revision === b.revision
  );
}
