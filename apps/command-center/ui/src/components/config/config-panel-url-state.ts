import type { FlowType } from '@farmslot/protocol';

import type { FlowMode } from '../flow-graph/flow-graph-data.js';

export type ConfigProjectTab = 'config' | 'maturity' | 'templates' | 'learnings';

const CONFIG_PROJECT_TABS: readonly ConfigProjectTab[] = [
  'config',
  'maturity',
  'templates',
  'learnings',
];

function isConfigProjectTab(value: string): value is ConfigProjectTab {
  return (CONFIG_PROJECT_TABS as readonly string[]).includes(value);
}

export type ConfigPanelSelection =
  | { kind: 'pool'; machine: string }
  | { kind: 'project'; name: string; tab?: ConfigProjectTab }
  | { kind: 'maturity' }
  | { kind: 'flows' }
  | { kind: 'llm' }
  | { kind: 'settings' };

export interface ConfigPanelFlowsState {
  flowType: FlowType;
  mode: FlowMode;
  laneMode: string;
  project: string;
}

export interface ConfigPanelRouteState {
  selection: ConfigPanelSelection;
  flowsState?: ConfigPanelFlowsState;
}

export function parseConfigPanelRoute(path: string): ConfigPanelRouteState | null {
  if (!path) return null;
  if (path === 'flows' || path.startsWith('flows/')) {
    const parts = path.split('/');
    return {
      selection: { kind: 'flows' },
      flowsState:
        parts.length > 1
          ? {
              flowType: (parts[1] || 'fix-bug') as FlowType,
              mode: (parts[2] || 'interactive') as FlowMode,
              laneMode: parts[3] || 'phase',
              project: parts[4] || '',
            }
          : undefined,
    };
  }
  if (path.startsWith('project/')) {
    const rest = path.slice(8);
    const slash = rest.indexOf('/');
    if (slash === -1) return { selection: { kind: 'project', name: rest } };
    const name = rest.slice(0, slash);
    const candidateTab = rest.slice(slash + 1);
    return {
      selection: {
        kind: 'project',
        name,
        ...(isConfigProjectTab(candidateTab) && candidateTab !== 'config'
          ? { tab: candidateTab }
          : {}),
      },
    };
  }
  if (path.startsWith('pool/')) return { selection: { kind: 'pool', machine: path.slice(5) } };
  if (path === 'maturity') return { selection: { kind: 'maturity' } };
  if (path === 'llm') return { selection: { kind: 'llm' } };
  if (path === 'settings') return { selection: { kind: 'settings' } };
  return { selection: { kind: 'pool', machine: path } }; // backward compat: bare machine name
}

export function formatConfigPanelRoute(
  selection: ConfigPanelSelection,
  flowsState: ConfigPanelFlowsState,
): string {
  if (selection.kind === 'flows') {
    const { flowType, mode, laneMode, project } = flowsState;
    return `flows/${flowType}/${mode}/${laneMode}${project ? '/' + project : ''}`;
  }
  if (selection.kind === 'pool') return `pool/${selection.machine}`;
  if (selection.kind === 'project') {
    return selection.tab && selection.tab !== 'config'
      ? `project/${selection.name}/${selection.tab}`
      : `project/${selection.name}`;
  }
  if (selection.kind === 'maturity') return 'maturity';
  if (selection.kind === 'settings') return 'settings';
  return 'llm';
}
