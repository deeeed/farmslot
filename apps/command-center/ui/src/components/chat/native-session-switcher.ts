import { html, nothing } from 'lit';

import { type NativeSessionInfo, nativeSessionObservableWorkView } from '@farmslot/protocol';

import '../shared/sleek-select.js';

import type { SleekPickerFilterPill } from '../shared/sleek-picker-model.js';

/**
 * Session switcher and New session button for the native-only shell. Farm users switch and
 * start sessions from the Sessions screen and Quick Actions, so their chat header omits these.
 */
export interface NativeSessionSwitcher {
  sessions: readonly NativeSessionInfo[];
  select(id: string, executionNodeId?: string): void;
}

/** Only the native-only shell gets the switcher; worker and fixed-target views never do. */
export function headerSessionSwitcher(host: {
  hasFarmWorkspaceAccess: boolean;
  worker?: unknown;
  fixedTarget?: unknown;
  sessions: readonly NativeSessionInfo[];
  selectRouted(id: string, executionNodeId?: string): void;
}): NativeSessionSwitcher | undefined {
  if (host.hasFarmWorkspaceAccess || host.worker || host.fixedTarget) return undefined;
  return { sessions: host.sessions, select: (id, node = 'local') => host.selectRouted(id, node) };
}

export function isLiveNativeSessionState(state: NativeSessionInfo['state']): boolean {
  return state !== 'closed' && state !== 'failed';
}

/** Value encoding shared by the switcher options and its current value. */
export function nativeSessionChoice(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
): string {
  return session.executionNodeId === 'local'
    ? session.id
    : JSON.stringify([session.executionNodeId, session.id]);
}

export function nativeSessionFilterPills(
  sessions: readonly Pick<NativeSessionInfo, 'state'>[],
): SleekPickerFilterPill[] {
  const activeCount = sessions.filter((item) => isLiveNativeSessionState(item.state)).length;
  return [
    { id: 'active', label: 'Active', count: activeCount },
    { id: 'all', label: 'All', count: sessions.length },
  ];
}

/** The option's unit: a text line, a bar, and the badges of the header strip. */
function observableWorkOption({ observableWork, state }: NativeSessionInfo) {
  if (!observableWork || !isLiveNativeSessionState(state)) return undefined;
  const { counts, label, stateLabel, needsDecision, verified, progress } =
    nativeSessionObservableWorkView(observableWork);
  return {
    line: `${[counts, label].filter(Boolean).join(' · ')} — `,
    percent: progress?.percent,
    badges: [
      needsDecision ? 'warn:Needs decision' : '',
      verified ? 'ok:Verified' : '',
      `default:${stateLabel}`,
    ]
      .filter(Boolean)
      .join('|'),
  };
}

function renderSessionOption(item: NativeSessionInfo, selected: boolean) {
  const folder = item.cwd.split('/').filter(Boolean).at(-1) || item.id.slice(0, 8);
  const badgeTone =
    item.state === 'idle'
      ? 'ok'
      : item.state === 'failed'
        ? 'fail'
        : item.state === 'closed'
          ? 'default'
          : 'accent';
  const alias = item.name?.trim();
  const profileLabel = item.profileId ?? 'node default';
  const work = observableWorkOption(item);
  return html`<option
    value=${nativeSessionChoice(item)}
    data-filter=${isLiveNativeSessionState(item.state) || selected ? 'active' : 'closed'}
    data-keywords=${alias ?? ''}
    data-subtitle=${`${work?.line ?? ''}${item.cwd} · ${item.executionNodeId} · ${profileLabel}`}
    data-progress=${work?.percent ?? nothing}
    data-extra-badges=${work?.badges ?? nothing}
    data-badge=${item.state}
    data-badge-tone=${badgeTone}
    .selected=${selected}
  >
    ${`${alias ? `${alias} · ` : ''}${item.runner} · ${item.model ?? 'default'} · ${folder} · ${item.executionNodeId} · ${profileLabel} · ${item.id.slice(0, 8)} · ${item.state}`}
  </option>`;
}

export function renderNativeSessionSwitcher(options: {
  switcher: NativeSessionSwitcher;
  selectedId: string;
  selectedNodeId: string;
  hasSession: boolean;
  busy: boolean;
}) {
  const { switcher, selectedId, selectedNodeId } = options;
  const isSelected = (item: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>) =>
    item.id === selectedId && item.executionNodeId === selectedNodeId;
  const selectedMissing = Boolean(selectedId) && !switcher.sessions.some(isSelected);
  const selectedValue = selectedId
    ? nativeSessionChoice({ id: selectedId, executionNodeId: selectedNodeId })
    : '';
  return html`<label class="inline"
      >Sessions<sleek-select
        compact
        searchable
        mode="modal"
        heading="Switch Chat"
        description="Resume an existing session or start a new one."
        searchPlaceholder="Search sessions by runner, folder, or node…"
        activeFilter="active"
        .filterPills=${nativeSessionFilterPills(switcher.sessions)}
        data-testid="native-session-select"
        @change=${(e: Event) => {
          const value = (e.target as HTMLElement & { value: string }).value;
          const selected = switcher.sessions.find((item) => nativeSessionChoice(item) === value);
          if (selected) switcher.select(selected.id, selected.executionNodeId);
          else if (!value) switcher.select('');
        }}
        .value=${selectedValue}
      >
        <option
          value=""
          data-filter="active"
          data-subtitle="Start a new Farmslot Chat session"
          .selected=${!selectedId}
        >
          Existing sessions
        </option>
        ${selectedMissing
          ? html`<option
              .selected=${true}
              data-filter="active"
              data-badge="Unavailable"
              data-badge-tone="fail"
              value=${selectedValue}
            >
              ${selectedNodeId} · ${selectedId.slice(0, 8)} · Unavailable
            </option>`
          : nothing}
        ${switcher.sessions.map((item) => renderSessionOption(item, isSelected(item)))}
      </sleek-select></label
    >
    ${options.hasSession
      ? html`<button
          data-testid="native-new"
          ?disabled=${options.busy}
          @click=${() => switcher.select('')}
        >
          New session
        </button>`
      : nothing}`;
}
