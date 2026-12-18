import {
  canonicalPrincipalGeneration,
  type Principal,
  type RuntimeCapabilityLeaseAuthority,
  type RuntimeCapabilityLeaseOwner,
  type RuntimeCapabilityWindow,
  type SharedDeviceControlBinding,
  SharedDeviceRefusal,
  type SharedDeviceWindowView,
} from '@farmslot/protocol';

/**
 * ADR-080 B3.1: who may act on a shared-device window.
 *
 * Authority is server-derived and checked by KIND first. The run engine acts
 * for the run owner whatever the authority says, so a legacy lease keeps
 * working for its run. A principal acts only on its own current generation; a
 * `legacy-unattributed` record refuses every non-admin principal by
 * construction, with no id comparison (a principal literally named `legacy`
 * matches nothing).
 */
export type SharedDeviceActor =
  | { kind: 'run-engine'; runId: string }
  | { kind: 'principal'; principal: Principal };

/** Current generation of a principal id, or `null` once retired. */
export type PrincipalGenerationLookup = (principalId: string) => number | null;

function isAdmin(principal: Principal): boolean {
  return principal.roles.some((binding) => binding.role === 'admin');
}

export function authorizeSharedDeviceMutation(
  target: { owner: RuntimeCapabilityLeaseOwner; authority: RuntimeCapabilityLeaseAuthority },
  actor: SharedDeviceActor,
  currentGeneration: PrincipalGenerationLookup,
): void {
  if (actor.kind === 'run-engine') {
    if (actor.runId === target.owner.runId) return;
    throw new SharedDeviceRefusal(
      'authority-refused',
      `run ${actor.runId} does not own this window`,
    );
  }
  if (isAdmin(actor.principal)) return;
  const authority = target.authority;
  switch (authority.kind) {
    case 'legacy-unattributed':
      throw new SharedDeviceRefusal(
        'authority-refused',
        `a legacy-unattributed lease (adopted ${authority.adoptedAt}) can only be changed by an admin`,
      );
    case 'principal': {
      const generation = actor.principal.generation ?? 0;
      if (
        authority.principalId !== actor.principal.id ||
        authority.principalGeneration !== generation ||
        currentGeneration(authority.principalId) !== generation
      ) {
        throw new SharedDeviceRefusal(
          'authority-refused',
          'the window belongs to another principal or an earlier generation',
        );
      }
      return;
    }
  }
}

/**
 * The binding ADR-081 consumes. Only a `ready` window with live principal
 * authority exports; the generation is the canonical decimal of the CURRENT
 * generation, which must equal the one recorded at admission.
 */
export function exportSharedDeviceControlBinding(
  window: RuntimeCapabilityWindow,
  currentGeneration: PrincipalGenerationLookup,
): SharedDeviceControlBinding {
  if (window.state !== 'ready') {
    throw new SharedDeviceRefusal(
      'stale-epoch',
      `window ${window.id} is ${window.state}, not ready`,
    );
  }
  if (window.authority.kind !== 'principal') {
    throw new SharedDeviceRefusal(
      'authority-refused',
      'a legacy-unattributed window exports no binding',
    );
  }
  const current = currentGeneration(window.authority.principalId);
  if (current === null || current !== window.authority.principalGeneration) {
    throw new SharedDeviceRefusal(
      'authority-refused',
      `principal ${window.authority.principalId} was reissued or retired since admission`,
    );
  }
  return {
    slotId: window.slotId,
    slotEpoch: window.slotEpoch,
    windowId: window.id,
    state: 'ready',
    physicalId: window.physicalId,
    principalId: window.authority.principalId,
    principalGeneration: canonicalPrincipalGeneration(current),
    handoffEpoch: window.handoffEpoch,
  };
}

/** Foreign holders and waiters are reduced to a label: no workspace, links or counts. */
export function redactSharedDeviceWindow(
  window: RuntimeCapabilityWindow,
  ownedPrincipalIds: ReadonlySet<string> | 'all',
): SharedDeviceWindowView {
  const owned =
    ownedPrincipalIds === 'all' ||
    (window.authority.kind === 'principal' && ownedPrincipalIds.has(window.authority.principalId));
  if (owned) return structuredClone(window);
  return {
    redacted: true,
    kind: 'run',
    label: 'another principal',
    physicalId: window.physicalId,
    state: window.state,
  };
}

/** Authority a new window records for a run, derived from the run record only. */
export function authorityForRunPrincipal(
  principalId: string | undefined,
  currentGeneration: PrincipalGenerationLookup,
  now: string,
): RuntimeCapabilityLeaseAuthority {
  const generation = principalId ? currentGeneration(principalId) : null;
  if (!principalId || generation === null) return { kind: 'legacy-unattributed', adoptedAt: now };
  return { kind: 'principal', principalId, principalGeneration: generation };
}
