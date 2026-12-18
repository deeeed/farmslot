// ADR-080 Part A: Read-only capability/lease strip at the bottom of the `#sessions` rail.
import { html, nothing } from 'lit';

import type {
  RuntimeCapabilityClaimEntry,
  RuntimeCapabilityClaimOwnerView,
  WorkbenchRowKey,
} from '@farmslot/protocol';

function formatHoldAge(sinceIso: string): string {
  const ms = Date.now() - Date.parse(sinceIso);
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

function renderOwner(
  owner: RuntimeCapabilityClaimOwnerView,
  onSelect: (key: WorkbenchRowKey) => void,
) {
  if (owner.redacted) {
    return html`<span class="wb-redacted-owner" data-redacted="true">${owner.label}</span>`;
  }
  return html`<button
    type="button"
    class="wb-link-btn"
    data-claim-owner-key=${owner.rowKey}
    @click=${() => onSelect(owner.rowKey)}
  >
    ${owner.label}
  </button>`;
}

export function renderWorkbenchLeaseStrip(
  claims: readonly RuntimeCapabilityClaimEntry[],
  onSelect: (key: WorkbenchRowKey) => void,
) {
  return html`<section class="wb-lease-strip" data-testid="workbench-lease-strip">
    <div class="wb-lease-strip-title">Device &amp; Capability Leases (${claims.length})</div>
    ${claims.length === 0
      ? html`<div class="wb-row-meta">No active capability leases.</div>`
      : claims.map(
          (claim) =>
            html`<div class="wb-claim-row" data-claim-id=${claim.claimId}>
              <span class="wb-badge">${claim.state}</span>
              <strong>${claim.label}</strong>
              ${claim.machine ? html`<span>@${claim.machine}</span>` : nothing}
              <span>${formatHoldAge(claim.since)}</span>
              ${claim.holder
                ? html`<span>holder: ${renderOwner(claim.holder, onSelect)}</span>`
                : nothing}
              ${claim.totalWaiters > 0
                ? html`<span data-claim-waiters=${claim.totalWaiters}
                    >waiters (${claim.totalWaiters}):
                    ${claim.waiters.map(
                      (waiter, idx) =>
                        html`${idx > 0 ? ', ' : ''}#${waiter.position}
                        ${renderOwner(waiter.owner, onSelect)}`,
                    )}${claim.waitersTruncated ? '…' : ''}</span
                  >`
                : nothing}
            </div>`,
        )}
  </section>`;
}
