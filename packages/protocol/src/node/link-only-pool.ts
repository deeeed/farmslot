// A member's own machine is reached only through the connection its node opened (ADR-084 slice 4).

export const NODE_LINK_FLAG = 'FARMSLOT_NODE_LINK_ENABLED';

const LINK_ONLY_USER = 'link-only';
/** RFC 2606 reserves `.invalid`, so this never resolves, whatever a hosts file or DNS says. */
const LINK_ONLY_SUFFIX = '.link-only.invalid';

/** An empty target would mean "run it here", so a link-only machine has one that reaches nothing. */
export function linkOnlyTarget(machine: string): { host: string; ssh_user: string } {
  return { host: `${machine}${LINK_ONLY_SUFFIX}`, ssh_user: LINK_ONLY_USER };
}

/**
 * Applied to every pool file as it is read, so that a hand edit cannot give a registered machine
 * SSH, review capacity or an enabled slot.
 */
export function linkOnlyPool(pool: object): object {
  if (!('registration' in pool) || pool.registration === undefined) return pool;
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
  const named = argv.join(' ').match(/link-only@([\w.-]+)\.link-only\.invalid/u);
  if (named)
    throw new Error(
      `${named[1]} is a member's machine. The gateway reaches it only through its node connection, never over SSH.`,
    );
}
