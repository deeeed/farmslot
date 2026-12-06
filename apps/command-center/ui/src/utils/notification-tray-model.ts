import type { NotificationCategory, PendingDecision } from '@farmslot/protocol';

export const MAX_RECENT_ACTIVITY = 25;

export interface TrayItem {
  id: string;
  title: string;
  body: string;
  route: string;
  needsYou: boolean;
  current: boolean;
  observedAt?: number;
  view?: 'update';
  retry?: () => void;
}

export interface ActivityItem {
  id: string;
  category: NotificationCategory;
  title: string;
  body: string;
  route: string;
  createdAt: number;
  read: boolean;
  openCopilotOverlay?: boolean;
}

export interface ActivityEventInput {
  id: string;
  category: NotificationCategory;
  title: string;
  body: string;
  route: string;
  createdAt?: number;
  read?: boolean;
  openCopilotOverlay?: boolean;
}

type DecisionNotice = Pick<
  PendingDecision,
  'id' | 'type' | 'title' | 'description' | 'slotId' | 'runMeta'
>;

/** Current conditions plus a bounded Recent Activity ring buffer. No persistence or timers. */
export class NotificationTrayModel {
  private owner?: string;
  private sources = new Map<object | string, TrayItem[]>();
  private decisionKeys = new Set<string>();
  private decisionsReady = false;
  private activityBuffer: ActivityItem[] = [];
  private listeners = new Set<() => void>();
  constructor(private readonly alert: (item: TrayItem) => void) {}
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  setOwner(owner?: string): void {
    if (owner === this.owner) return;
    this.owner = owner;
    this.sources.clear();
    this.decisionKeys.clear();
    this.decisionsReady = false;
    this.activityBuffer = [];
    this.changed();
  }
  set(source: object | string, owner: string | undefined, items: TrayItem[]): void {
    if (!owner || owner !== this.owner) return;
    if (items.length) this.sources.set(source, items);
    else this.sources.delete(source);
    this.changed();
  }
  clear(source: object | string): void {
    if (this.sources.delete(source)) this.changed();
  }
  decisions(
    owner: string | undefined,
    decisions: readonly DecisionNotice[],
    current: boolean,
  ): void {
    if (!owner || owner !== this.owner) return;
    const grouped = new Map<string, TrayItem>();
    for (const decision of decisions) {
      const runId = decision.runMeta?.runId;
      const id = runId
        ? `run:${runId}:decision`
        : decision.slotId
          ? `slot:${decision.slotId}:${decision.type}`
          : `decision:${decision.id}`;
      if (grouped.has(id)) continue;
      grouped.set(id, {
        id,
        title: decision.title,
        body: decision.description,
        route: runId
          ? `#run/${encodeURIComponent(runId)}`
          : decision.slotId
            ? `#slot/${encodeURIComponent(decision.slotId)}`
            : '#decisions',
        needsYou: true,
        current,
      });
    }
    if (current) {
      if (this.decisionsReady)
        for (const [id, item] of grouped) if (!this.decisionKeys.has(id)) this.alert(item);
      this.decisionsReady = true;
      this.decisionKeys = new Set(grouped.keys());
    }
    this.set('decisions', owner, [...grouped.values()]);
  }
  pushActivity(owner: string | undefined, event: ActivityEventInput): boolean {
    if (!owner || owner !== this.owner) return false;
    if (this.activityBuffer.some((item) => item.id === event.id)) return false;
    const item: ActivityItem = {
      id: event.id,
      category: event.category,
      title: event.title,
      body: event.body,
      route: event.route,
      createdAt: event.createdAt ?? Date.now(),
      read: event.read ?? false,
      ...(event.openCopilotOverlay ? { openCopilotOverlay: true } : {}),
    };
    this.activityBuffer = [item, ...this.activityBuffer].slice(0, MAX_RECENT_ACTIVITY);
    this.changed();
    return true;
  }
  markActivityRead(id: string): void {
    let updated = false;
    this.activityBuffer = this.activityBuffer.map((item) => {
      if (item.id !== id || item.read) return item;
      updated = true;
      return { ...item, read: true };
    });
    if (updated) this.changed();
  }
  markAllRead(): void {
    if (!this.activityBuffer.some((item) => !item.read)) return;
    this.activityBuffer = this.activityBuffer.map((item) =>
      item.read ? item : { ...item, read: true },
    );
    this.changed();
  }
  clearActivity(): void {
    if (this.activityBuffer.length === 0) return;
    this.activityBuffer = [];
    this.changed();
  }
  get activity(): readonly ActivityItem[] {
    return [...this.activityBuffer];
  }
  get unreadCount(): number {
    let count = 0;
    for (const item of this.activityBuffer) {
      if (!item.read) count += 1;
    }
    return count;
  }
  get items(): TrayItem[] {
    const items = new Map<string, TrayItem>();
    for (const group of this.sources.values())
      for (const item of group) {
        const prior = items.get(item.id);
        if (!prior || item.current || !prior.current) items.set(item.id, item);
      }
    return [...items.values()].sort(
      (a, b) =>
        Number(b.needsYou && b.current) - Number(a.needsYou && a.current) ||
        a.id.localeCompare(b.id),
    );
  }
  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
