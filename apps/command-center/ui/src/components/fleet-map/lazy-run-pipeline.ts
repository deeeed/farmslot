import { html, type TemplateResult } from 'lit';

import type { Run, TaskProgressResult } from '@farmslot/protocol';

import { createLazyViewRegistry } from '../../utils/lazy-views.js';
import { type LazyViewUpdateHost, renderLazyView } from '../shared/lazy-view-renderer.js';

export const runPipelineLazyView = createLazyViewRegistry({
  pipeline: {
    label: 'Run Pipeline',
    tagName: 'run-pipeline',
    load: () => import('../runs/run-pipeline.js'),
  },
});

export interface ExpandedRunProgressQueryLike {
  readonly belongsToWorkspace: boolean;
  readonly state: { readonly data?: TaskProgressResult };
}

export function renderLazyRunPipeline(
  detail: Run,
  progressQuery: ExpandedRunProgressQueryLike,
  host: LazyViewUpdateHost,
): TemplateResult {
  const taskProgress = progressQuery.belongsToWorkspace
    ? progressQuery.state.data?.structured
    : undefined;
  return renderLazyView(
    runPipelineLazyView,
    'pipeline',
    () => html`<run-pipeline .run=${detail} .taskProgress=${taskProgress}></run-pipeline>`,
    host,
  );
}
