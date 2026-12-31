import { type GatewayUpdateStatus, shouldDeliverNotification } from '@farmslot/protocol';
import type { ResourceQuery, ResourceQueryState } from '@farmslot/protocol/client-cache';

import {
  type ActivityEventInput,
  NotificationTrayModel,
  type TrayItem,
} from './notification-tray-model.js';
import { getNotificationPreferences, notify } from './notifications.js';
import { progressReadNotice } from './progress-read-status.js';
import {
  heldDataIsSaved,
  isExpectedReadAbsence,
  isSupersededRead,
} from './resource-read-status.js';

export const notificationTray = new NotificationTrayModel((item) =>
  notify(item.title, {
    body: item.body,
    tag: item.id,
    route: item.route,
    attention: true,
    category: 'decisions',
    dedupe: false,
  }),
);

export interface PublishActivityOptions {
  isWatched?: boolean;
  notifySystem?: boolean;
}

/**
 * Record an orchestrator event into the tray's Recent Activity ring buffer and
 * fire an OS/sound alert when notification preferences allow delivery.
 * When snoozed, the item is still captured quietly in Recent Activity so operators
 * can review missed events without interrupting focus.
 */
export function publishActivityNotice(
  owner: string | undefined,
  event: ActivityEventInput,
  options?: PublishActivityOptions,
): boolean {
  const preferences = getNotificationPreferences();
  const decision = shouldDeliverNotification(preferences, {
    category: event.category,
    isWatched: options?.isWatched,
  });
  if (!decision.deliver && decision.reason !== 'snoozed') {
    return false;
  }
  const added = notificationTray.pushActivity(owner, event);
  if (!added) return false;
  if (options?.notifySystem !== false && decision.deliver) {
    notify(event.title, {
      body: event.body,
      tag: event.id,
      route: event.openCopilotOverlay ? '#copilot-overlay' : event.route,
      category: event.category,
      isWatched: options?.isWatched,
      dedupe: false,
    });
  }
  return true;
}

const labels: Record<string, string> = {
  'run.list': 'Runs',
  'run.get': 'Run',
  'run.family': 'Family',
  'task.progress': 'Task progress',
  'run.taskProgress': 'Task progress',
  'decision.list': 'Needs You',
  'fleet.status': 'Fleet',
  'gateway.status': 'Farmslot updates',
  'node.list': 'Nodes',
  'config.projects': 'Projects',
  'project.sourceStatus': 'Farm source',
  'sources.status': 'Sources',
  'dispatch.queue.list': 'Dispatch queue',
};
/** Product names keep their capitals inside a sentence; other labels read lower case. */
const NAMED_VIEW_LABELS: ReadonlySet<string> = new Set(['Needs You']);

function inlineLabel(label: string): string {
  return NAMED_VIEW_LABELS.has(label) ? label : label.toLowerCase();
}

function readRoute(query: ResourceQuery, fallback: string): string {
  const params = query.params;
  if (params && typeof params === 'object') {
    if ('runId' in params && typeof params.runId === 'string')
      return `#run/${encodeURIComponent(params.runId)}`;
    if ('slotId' in params && typeof params.slotId === 'string')
      return `#slot/${encodeURIComponent(params.slotId)}`;
    if ('familyId' in params && typeof params.familyId === 'string')
      return `#family/${encodeURIComponent(params.familyId)}`;
  }
  return fallback;
}
interface ReadNoticeContext {
  connected: boolean;
  retry?: () => void;
}

/** One item per canonical query, even when several mounted cards observe it. */
export function publishReadNotice(
  source: object | string,
  owner: string | undefined,
  query: ResourceQuery,
  state: ResourceQueryState,
  route: string,
  context: ReadNoticeContext,
): void {
  const retry = context.retry;
  if (query.method === 'task.progress') {
    const notice = progressReadNotice(state, context.connected);
    notificationTray.set(
      source,
      owner,
      notice
        ? [
            {
              id: `read:${query.id}`,
              title: notice.text,
              body: notice.detail ?? '',
              route: readRoute(query, route),
              needsYou: false,
              current: false,
              retry: notice.kind === 'error' ? retry : undefined,
              observedAt: state.sourceObservation?.observedAt ?? state.observedAt,
            },
          ]
        : [],
    );
    return;
  }
  if (isExpectedReadAbsence(state)) {
    notificationTray.clear(source);
    return;
  }
  const label = labels[query.method] ?? 'This view';
  const error = isSupersededRead(state.error) ? undefined : state.error;
  const stale = heldDataIsSaved(state, context.connected);
  const target = readRoute(query, route);
  const missing = error?.code === 'RUN_NOT_FOUND';
  const item: TrayItem | undefined = missing
    ? undefined
    : error
      ? {
          id: `read:${query.id}`,
          title: `Could not refresh ${inlineLabel(label)}`,
          body: error.message,
          route: target,
          needsYou: false,
          current: false,
          retry,
          observedAt: state.sourceObservation?.observedAt ?? state.observedAt,
        }
      : stale
        ? {
            id: `read:${query.id}`,
            title: `Saved ${inlineLabel(label)}`,
            body: 'Actions wait for a current read.',
            route: target,
            observedAt: state.sourceObservation?.observedAt ?? state.observedAt,
            needsYou: false,
            current: false,
          }
        : undefined;
  notificationTray.set(source, owner, item ? [item] : []);
}
export function updateNoticeKey(status: GatewayUpdateStatus): string | null {
  return status.operation
    ? `${status.remoteSha}:${status.operation.id}:${status.operation.phase}`
    : status.remoteSha;
}

export function isUpdateNoticeOpen(
  status: GatewayUpdateStatus,
  dismissedKey?: string | null,
): boolean {
  const key = updateNoticeKey(status);
  return Boolean(
    (status.updateAvailable || status.operation) &&
    (status.operation?.phase === 'running' || !key || key !== dismissedKey),
  );
}

export function publishUpdateNotice(
  owner: string | undefined,
  status?: GatewayUpdateStatus | null,
  dismissedKey?: string | null,
): void {
  const visible = status && isUpdateNoticeOpen(status, dismissedKey);
  const phase = status?.operation?.phase;
  notificationTray.set(
    'update',
    owner,
    visible
      ? [
          {
            id: 'gateway-update',
            title:
              phase === 'running'
                ? 'Updating Farmslot'
                : phase === 'error'
                  ? 'Farmslot update failed'
                  : phase === 'complete'
                    ? 'Farmslot update complete'
                    : 'Farmslot update available',
            body: status.operation?.message ?? status.remoteSha?.slice(0, 8) ?? '',
            route: '#doctor',
            needsYou: false,
            current: true,
            view: 'update',
          },
        ]
      : [],
  );
}
