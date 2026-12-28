// A member's own machine is reached only through the connection its node opened (ADR-084 slice 4).

export const NODE_LINK_FLAG = 'FARMSLOT_NODE_LINK_ENABLED';

export const LINK_ONLY_USER = 'link-only';
/** RFC 2606 reserves `.invalid`, so this never resolves, whatever a hosts file or DNS says. */
const LINK_ONLY_SUFFIX = '.link-only.invalid';

/** An empty target would mean "run it here", so a link-only machine has one that reaches nothing. */
export function linkOnlyTarget(machine: string): { host: string; ssh_user: string } {
  return { host: `${machine}${LINK_ONLY_SUFFIX}`, ssh_user: LINK_ONLY_USER };
}

/** Whether a pool names no host to reach over SSH, as for a machine behind NAT. */
export function hasNoSshTarget(pool: object): boolean {
  const host = 'host' in pool ? pool.host : undefined;
  return typeof host !== 'string' || !host.trim() || host.endsWith(LINK_ONLY_SUFFIX);
}

/**
 * Applied to every pool file as it is read, so that a hand edit cannot give a registered machine
 * SSH, review capacity or an enabled slot. An operator's pool without a host keeps its slots, and
 * its `ssh_user`, which also names the home that `~/` repositories are in.
 */
export function linkOnlyPool(pool: object): object {
  if (!('registration' in pool) || pool.registration === undefined)
    return 'machine' in pool && hasNoSshTarget(pool)
      ? {
          ...linkOnlyTarget(String(pool.machine)),
          ...pool,
          host: linkOnlyTarget(String(pool.machine)).host,
        }
      : pool;
  const slots: unknown[] = 'slots' in pool && Array.isArray(pool.slots) ? pool.slots : [];
  return {
    ...pool,
    ...linkOnlyTarget('machine' in pool ? String(pool.machine) : 'unknown'),
    env: {
      ...('env' in pool && pool.env && typeof pool.env === 'object' ? pool.env : {}),
      [NODE_LINK_FLAG]: '1',
    },
    review_workspaces: { max_concurrent: 0 },
    slots: slots.map((slot) =>
      slot && typeof slot === 'object' ? { ...slot, enabled: false, mode: 'disabled' } : slot,
    ),
  };
}

/** The last check before a process starts: no command line may name a link-only machine. */
export function assertNoLinkOnlySsh(argv: readonly string[]): void {
  const named = argv.join(' ').match(/@([\w.-]+)\.link-only\.invalid/u);
  if (named)
    throw new Error(
      `${named[1]} has no SSH target. The gateway reaches it only through its node connection, never over SSH.`,
    );
}
