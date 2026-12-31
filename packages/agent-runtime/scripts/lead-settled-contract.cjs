'use strict';

/**
 * A lead settles a lightweight interactive dev run by talking to its worker (ADR-088), so no
 * report, recipe or acceptance ledger has to exist first. Any other contract comes back unchanged.
 * @template {{ flowType: string, mode?: string, acceptance?: object }} T
 * @param {T} contract
 * @param {string | undefined} devInteractiveProfile
 * @returns {T}
 */
function relaxForLead(contract, devInteractiveProfile) {
  if (
    contract.flowType !== 'dev' ||
    contract.mode !== 'interactive' ||
    devInteractiveProfile !== 'lightweight'
  )
    return contract;
  return {
    ...contract,
    leadSettles: true,
    acceptance: { ...contract.acceptance, require: false },
    commands: {
      complete: { artifacts: [] },
      'no-change': { artifacts: [] },
      blocked: { artifacts: [] },
    },
    whenPresent: [],
  };
}

module.exports = { relaxForLead };
