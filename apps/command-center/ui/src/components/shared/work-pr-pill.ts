import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import {
  Methods,
  monitoredPRCi,
  nativeSessionPrKey,
  type NativeSessionPrLink,
  type PRWatchListResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';
import { WORK_PR_CI } from '@farmslot/protocol/native-session-models';
import { colors } from '@farmslot/theme';

import { ResourceQueryController } from './resource-query-controller.js';

export type WorkPrPillTarget = Pick<NativeSessionPrLink, 'host' | 'repo' | 'number'>;
type PrCi = NonNullable<ReturnType<typeof monitoredPRCi>>;

const MARKS: Readonly<Record<PrCi, string>> = { pass: '✓', fail: '✕', pending: '●' };

/** A chat's first PR in pill order, open and newest, with the CI the farm's PR monitor last saw. Every pill shares one read. */
@customElement('work-pr-pill')
export class WorkPrPill extends LitElement {
  @property({ attribute: false }) prs: readonly WorkPrPillTarget[] = [];

  private readonly monitors = new ResourceQueryController<PRWatchListResult>(this);

  static styles = css`
    :host {
      flex: none;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    [data-ci='pass'] {
      color: ${unsafeCSS(colors.statusOk)};
    }
    [data-ci='fail'] {
      color: ${unsafeCSS(colors.statusFail)};
    }
    [data-ci='pending'] {
      color: ${unsafeCSS(colors.accentHover)};
    }
  `;

  override connectedCallback(): void {
    super.connectedCallback();
    this.monitors.setQuery(resourceQuery<PRWatchListResult>(Methods.PR_WATCH_LIST, {}));
  }

  private ci(pr: WorkPrPillTarget): PrCi | undefined {
    const key = nativeSessionPrKey(pr);
    const monitor = this.monitors.state.data?.monitors.find(
      ({ config }) => nativeSessionPrKey(config.pr) === key,
    );
    return monitor && monitoredPRCi(monitor);
  }

  render() {
    const pr = this.prs[0];
    if (!pr) return nothing;
    const ci = this.ci(pr);
    const more = this.prs.length - 1;
    return html`<span
      data-testid="work-pr"
      data-ci=${ci ?? 'unknown'}
      title=${`${pr.repo}#${pr.number}${ci ? ` · ${WORK_PR_CI[ci].label}` : ''}`}
      >PR #${pr.number}${ci ? ` · CI ${MARKS[ci]}` : ''}${more ? ` +${more}` : ''}</span
    >`;
  }
}

export function renderWorkPrPill(prs: readonly WorkPrPillTarget[] | undefined) {
  return prs?.length ? html`<work-pr-pill .prs=${prs}></work-pr-pill>` : nothing;
}
