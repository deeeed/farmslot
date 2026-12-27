import { html, type ReactiveController, type ReactiveControllerHost } from 'lit';

import {
  EVAL_COVERAGE_PREFLIGHT_TIMEOUT_MS,
  type EvalCoveragePreflightResult,
  Methods,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

import { type EvalCoverageView, evalCoverageView } from './eval-launch-readiness.js';

export interface EvalCoverageTarget {
  project: string;
  baseSha?: string | null;
}

const key = ({ project, baseSha }: EvalCoverageTarget) => `${project}|${baseSha}`;

/** Asks hosts for the native build of each base commit. Slow, so only an operator starts it. */
export class EvalCoverageController implements ReactiveController {
  private readonly results = new Map<string, EvalCoverageView>();
  checking = false;
  error = '';

  constructor(private readonly host: ReactiveControllerHost) {
    host.addController(this);
  }

  hostConnected(): void {}

  view(target: EvalCoverageTarget): EvalCoverageView {
    if (!target.baseSha)
      return {
        status: 'unpinned',
        label: 'Checked at launch',
        detail: 'The source records no base commit, so the gateway resolves it when it launches.',
      };
    return (
      this.results.get(key(target)) ??
      (this.checking
        ? { status: 'checking', label: 'Checking build…', detail: '' }
        : { status: 'unknown', label: 'Build not checked', detail: '' })
    );
  }

  async check(targets: readonly EvalCoverageTarget[]): Promise<void> {
    if (this.checking) return;
    const byProject = new Map<string, Set<string>>();
    for (const { project, baseSha } of targets) {
      if (!baseSha) continue;
      byProject.set(project, (byProject.get(project) ?? new Set<string>()).add(baseSha));
      this.results.delete(key({ project, baseSha }));
    }
    if (!byProject.size) return;
    this.checking = true;
    this.error = '';
    this.host.requestUpdate();
    try {
      await Promise.all(
        [...byProject].map(async ([project, commits]) => {
          const result = await gateway.request<EvalCoveragePreflightResult>(
            Methods.EVAL_COVERAGE_PREFLIGHT,
            { project, cases: [...commits].map((baseSha) => ({ id: baseSha, baseSha })) },
            EVAL_COVERAGE_PREFLIGHT_TIMEOUT_MS,
          );
          for (const entry of result.cases)
            this.results.set(key({ project, baseSha: entry.baseSha }), evalCoverageView(entry));
        }),
      );
    } catch (error) {
      // The check is advice: the operator sees the reason and the gateway checks again at launch.
      this.error = `Native build check failed: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      this.checking = false;
      this.host.requestUpdate();
    }
  }
}

export function renderCoverageBadge(view: EvalCoverageView) {
  return html`<span
    class="coverage-badge ${view.status}"
    data-testid="eval-coverage-status"
    title=${view.detail || view.label}
    >${view.label}</span
  >`;
}

export function renderCoverageCheck(
  coverage: EvalCoverageController,
  targets: readonly EvalCoverageTarget[],
) {
  return html`<button
      class="eval-button"
      data-testid="eval-coverage-check"
      ?disabled=${coverage.checking || !targets.some((target) => target.baseSha)}
      @click=${() => void coverage.check(targets)}
    >
      ${coverage.checking ? 'Checking native builds…' : 'Check native builds'}</button
    >${coverage.error ? html`<p role="alert">${coverage.error}</p>` : ''}`;
}
