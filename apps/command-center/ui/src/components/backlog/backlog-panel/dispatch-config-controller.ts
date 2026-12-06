import type {
  BacklogItem,
  BacklogUpdateInput,
  BacklogUpdateResult,
  ConfigProjectsResult,
  ConfigTemplateOptionsResult,
  FlowType,
  WorkerTemplateOption,
} from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../../gateway-client.js';
import { templateOptionsRequestKey } from '../../dispatch/dispatch-wizard-template-options.js';
import type { DispatchConfigChangeDetail } from '../../shared/dispatch-config-editor.js';
import { ResourceQueryController } from '../../shared/resource-query-controller.js';
import { canEditBacklogDispatchForUi } from '../backlog-panel-model.js';

import { getSelectedItem } from './query-selectors.js';
import type { BacklogPanelHost } from './types.js';
import { writeUrlState } from './url-state.js';

export function templateOptionsForItem(
  host: BacklogPanelHost,
  item: BacklogItem,
): WorkerTemplateOption[] {
  return host._configTemplateOptions[templateOptionsRequestKey(item.project, item.flowType)] ?? [];
}

export function templateOptionsStateForItem(
  host: BacklogPanelHost,
  item: BacklogItem,
): { loading: boolean; error: string } {
  const key = templateOptionsRequestKey(item.project, item.flowType);
  return {
    loading: host._configTemplateOptionsLoading[key] ?? false,
    error: host._configTemplateOptionsError[key] ?? '',
  };
}

export async function ensureDispatchConfigDataFor(
  host: BacklogPanelHost,
  project: string,
  flowType: FlowType,
): Promise<void> {
  host.configurationProjects.setQuery(resourceQuery<ConfigProjectsResult>(Methods.CONFIG_PROJECTS));
  const key = templateOptionsRequestKey(project, flowType);
  let query = host.configurationTemplates.get(key);
  if (!query) {
    query = new ResourceQueryController<ConfigTemplateOptionsResult>(host, (state) => {
      host._configTemplateOptions = {
        ...host._configTemplateOptions,
        [key]: state.data?.options ?? [],
      };
      host._configTemplateOptionsLoading = {
        ...host._configTemplateOptionsLoading,
        [key]: state.status === 'loading',
      };
      host._configTemplateOptionsError = {
        ...host._configTemplateOptionsError,
        [key]: state.error?.message ?? '',
      };
    });
    host.configurationTemplates.set(key, query);
    query.setQuery(
      resourceQuery<ConfigTemplateOptionsResult>(Methods.CONFIG_TEMPLATE_OPTIONS, {
        project,
        flowType,
      }),
    );
  }
  await Promise.all([
    host.configurationProjects.ready
      ? Promise.resolve(host.configurationProjects.state)
      : host.configurationProjects.retry(),
    query.ready ? Promise.resolve(query.state) : query.retry(),
  ]);
}

export async function ensureDispatchConfigData(
  host: BacklogPanelHost,
  item: BacklogItem,
): Promise<void> {
  return ensureDispatchConfigDataFor(host, item.project, item.flowType);
}

export function setDispatchConfigOpen(host: BacklogPanelHost, open: boolean): void {
  const selected = getSelectedItem(host);
  if (open && selected && !canEditBacklogDispatchForUi(selected)) return;
  host._dispatchConfigOpen = open;
  host._dispatchConfigError = '';
  writeUrlState(host);
  if (open && selected) {
    void ensureDispatchConfigData(host, selected).catch((error) => {
      host._dispatchConfigError = error instanceof Error ? error.message : String(error);
    });
  }
}

export async function updateDispatchConfig(
  host: BacklogPanelHost,
  item: BacklogItem,
  patch: BacklogUpdateInput,
): Promise<void> {
  host._dispatchConfigBusy = item.id;
  host._dispatchConfigError = '';
  try {
    host._backlogQuery.requireReady();
    await gateway.request<BacklogUpdateResult>(Methods.BACKLOG_UPDATE, {
      itemId: item.id,
      ...patch,
    });
  } catch (error) {
    host._dispatchConfigError = error instanceof Error ? error.message : String(error);
  } finally {
    host._dispatchConfigBusy = '';
  }
}

export function updateDispatchConfigFromEditor(
  host: BacklogPanelHost,
  item: BacklogItem,
  detail: DispatchConfigChangeDetail,
): Promise<void> {
  const {
    taskTemplateFileName: _taskTemplateFileName,
    skipPrepare: _skipPrepare,
    ...backlogPatch
  } = detail;
  return updateDispatchConfig(host, item, backlogPatch);
}
