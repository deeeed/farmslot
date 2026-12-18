import { css, LitElement, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type FleetPRRepairWorktreeEntry,
  type FleetPRRepairWorktreeHost,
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
  @state() private error = '';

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
    this.error = '';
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
        this.error = error instanceof Error ? error.message : String(error);
    } finally {
      const next = new Set(this.pruning);
      next.delete(entry.workspaceId);
      this.pruning = next;
    }
  }

  render() {
    return renderRepairWorktreesStrip(this.host, {
      pruning: this.pruning,
      error: this.error,
      onPrune: (entry) => void this.prune(entry),
    });
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'pr-repair-worktrees-strip': PRRepairWorktreesStrip;
  }
}
