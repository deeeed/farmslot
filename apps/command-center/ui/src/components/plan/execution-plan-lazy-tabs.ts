import { html, type TemplateResult } from 'lit';

import { AFK_MODE_DEFAULTS } from '@farmslot/protocol';

import { createLazyViewRegistry } from '../../utils/lazy-views.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';

import type { ExecutionPlanTab } from './execution-plan-model.js';
import { planRunLinkListener } from './plan-split-view.js';

export const executionPlanLazyTabs = createLazyViewRegistry<ExecutionPlanTab>({
  queue: {
    label: 'Backlog & Queue',
    tagName: 'backlog-panel',
    load: () => import('../backlog/backlog-panel.js'),
  },
  graph: {
    label: 'Plan board',
    tagName: 'work-graph-panel',
    load: () => import('../work-graph/work-graph-panel.js'),
  },
  ideas: {
    label: 'Roadmap',
    tagName: 'roadmap-panel',
    load: () => import('../roadmap/roadmap-panel.js'),
  },
});

export function renderExecutionPlanTabContent(
  activeTab: ExecutionPlanTab,
  afkGoalActive: boolean,
  queueMultiplexer: TemplateResult,
): TemplateResult {
  if (activeTab === 'queue') {
    return html`
      <div class="queue-section" @click=${planRunLinkListener}>
        ${queueMultiplexer}
        ${renderLazyView(
          executionPlanLazyTabs,
          'queue',
          () =>
            html`<backlog-panel
              .defaultWaitPolicy=${afkGoalActive ? AFK_MODE_DEFAULTS.waitPolicy : ''}
            ></backlog-panel>`,
        )}
      </div>
    `;
  }
  if (activeTab === 'graph') {
    return renderLazyView(
      executionPlanLazyTabs,
      'graph',
      () => html`<work-graph-panel @click=${planRunLinkListener}></work-graph-panel>`,
    );
  }
  return renderLazyView(
    executionPlanLazyTabs,
    'ideas',
    () => html`<roadmap-panel></roadmap-panel>`,
  );
}
