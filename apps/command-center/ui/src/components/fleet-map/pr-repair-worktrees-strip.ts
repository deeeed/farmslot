import { css, LitElement, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type FleetPRRepairWorktreeEntry,
  type FleetPRRepairWorktreeHost,
  hasRepairWorktreeCountdown,
  Methods,
  type PRWatchPruneWorkspaceResult,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

import { renderRepairWorktreesStrip } from './pr-repair-worktrees-strip-view.js';

/**
 * Host-card strip for zero-slot PR repair worktrees (ADR-078). Lazy-loaded by
 * machine-group only when the host holds at least one materialized worktree.
 * The prWatch.list cache owned by fleet-canvas publishes the post-prune state.
 */
@customElement('pr-repair-worktrees-strip')
export class PRRepairWorktreesStrip extends LitElement {
  @property({ attribute: false }) host?: FleetPRRepairWorktreeHost;
  @state() private pruning: ReadonlySet<string> = new Set();
  @state() private failure?: { workspaceId: string; message: string };
  /** Local clock for idle TTL countdowns; ticks only while an idle deadline is shown. */
  @state() private now = Date.now();
  private clock?: ReturnType<typeof setInterval>;

  static styles = css`
    :host {
      display: block;
      margin: ${unsafeCSS(spacing.sm)} 0;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .rw-strip {
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.md)};
      padding: ${unsafeCSS(spacing.xs)} ${unsafeCSS(spacing.md)};
      background: ${unsafeCSS(colors.bgSurface)};
    }
    summary {
      cursor: pointer;
      display: flex;
      gap: ${unsafeCSS(spacing.md)};
      align-items: center;
    }
    summary:hover {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .rw-title {
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .rw-count {
      padding: 0 ${unsafeCSS(spacing.sm)};
      border-radius: ${unsafeCSS(radii.sm)};
      background: ${unsafeCSS(colors.accentDim)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .rw-list {
      list-style: none;
      margin: ${unsafeCSS(spacing.sm)} 0 0;
      padding: 0;
      display: grid;
      gap: ${unsafeCSS(spacing.xs)};
    }
    .rw-entry {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto auto auto auto;
      gap: ${unsafeCSS(spacing.md)};
      align-items: center;
    }
    .rw-pr {
      color: ${unsafeCSS(colors.accentHover)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .rw-pr:hover {
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .rw-tier {
      padding: 0 ${unsafeCSS(spacing.sm)};
      border: 1px solid currentColor;
      border-radius: ${unsafeCSS(radii.sm)};
    }
    .rw-ttl-active {
      color: ${unsafeCSS(colors.statusWarn)};
    }
    .rw-ttl-expired {
      color: ${unsafeCSS(colors.statusFail)};
    }
    .rw-prune {
      font: inherit;
      padding: 1px ${unsafeCSS(spacing.md)};
      border: 1px solid ${unsafeCSS(colors.statusFail)};
      border-radius: ${unsafeCSS(radii.sm)};
      background: transparent;
      color: ${unsafeCSS(colors.statusFail)};
      cursor: pointer;
    }
    .rw-prune:hover:not(:disabled) {
      background: ${unsafeCSS(colors.statusFail)}22;
    }
    summary:focus-visible,
    .rw-pr:focus-visible,
    .rw-prune:focus-visible {
      outline: 1.5px solid ${unsafeCSS(colors.accent)};
      outline-offset: -1px;
    }
    .rw-prune:disabled {
      border-color: ${unsafeCSS(colors.textMuted)};
      color: ${unsafeCSS(colors.textMuted)};
      cursor: not-allowed;
    }
    .rw-error {
      margin-top: ${unsafeCSS(spacing.sm)};
      color: ${unsafeCSS(colors.statusFail)};
    }
  `;

  private async prune(entry: FleetPRRepairWorktreeEntry): Promise<void> {
    if (!entry.canPrune || this.pruning.has(entry.workspaceId)) return;
    const owner = getResourceWorkspaceKey();
    const epoch = gateway.connectionEpoch;
    this.pruning = new Set([...this.pruning, entry.workspaceId]);
    this.failure = undefined;
    try {
      await gateway.request<PRWatchPruneWorkspaceResult>(
        Methods.PR_WATCH_PRUNE_WORKSPACE,
        {
          id: entry.monitorId,
          revision: entry.monitorRevision,
          machine: entry.machine,
          workspaceId: entry.workspaceId,
        },
        120_000,
      );
    } catch (error) {
      // The gateway rejects stale revisions and active-repair ownership; show its reason.
      if (owner === getResourceWorkspaceKey() && epoch === gateway.connectionEpoch)
        this.failure = {
          workspaceId: entry.workspaceId,
          message: error instanceof Error ? error.message : String(error),
        };
    } finally {
      const next = new Set(this.pruning);
      next.delete(entry.workspaceId);
      this.pruning = next;
    }
  }

  protected updated(): void {
    const ticking = hasRepairWorktreeCountdown(this.host?.entries ?? [], this.now);
    if (ticking && !this.clock) this.clock = setInterval(() => (this.now = Date.now()), 30_000);
    else if (!ticking) this.stopClock();
  }

  connectedCallback(): void {
    super.connectedCallback();
    // A re-attached strip refreshes its clock; updated() then restarts the ticker.
    this.now = Date.now();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stopClock();
  }

  private stopClock(): void {
    clearInterval(this.clock);
    this.clock = undefined;
  }

  render() {
    return renderRepairWorktreesStrip(this.host, {
      pruning: this.pruning,
      ...(this.failure ? { failure: this.failure } : {}),
      now: this.now,
      onPrune: (entry) => void this.prune(entry),
    });
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'pr-repair-worktrees-strip': PRRepairWorktreesStrip;
  }
}
