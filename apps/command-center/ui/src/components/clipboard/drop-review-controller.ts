import type { LitElement, ReactiveController } from 'lit';

import {
  applyDropLayoutReport,
  DROP_LAYOUT_WIDTHS,
  type DropDomTarget,
  type DropFindingStatus,
  dropFindingStatus,
  dropFindingVersion,
  type DropLayoutEntry,
  type DropLayoutLimitHit,
  type DropLayoutReport,
  dropLayoutStorageKey,
  type DropReviewEvent,
  markDropFindingsSent,
  parseDropLayoutEntries,
} from '@farmslot/protocol';

import { getBrowserLocalStorage } from '../../utils/storage.js';

import { DropReviewFrame, type DropVersion } from './drop-review-frame.js';

/** The offscreen frame's height; long pages scroll in it as they would on a device. */
const CHECK_HEIGHT = 900;
const CHECK_MS = 15_000;
/** Widths checked at once: the two standard ones, then those of findings being followed. */
const WIDTHS_MAX = 6;

export type DropCheckState = 'complete' | 'checking' | DropLayoutLimitHit;

export interface DropFindingRow {
  entry: DropLayoutEntry;
  status: DropFindingStatus;
  /** Last measured on an earlier version, and no complete check of this one has settled it. */
  unverified: boolean;
}

/** What the notes around the frames ask of them, on every update. */
export interface DropReviewNeeds {
  /** The HTML version on screen; undefined when it has no static copy. */
  drop?: DropVersion;
  /** Workspace (gateway and principal) the record is private to; empty keeps it in memory. */
  scope: string;
  /** Annotate mode is on. */
  active: boolean;
  /** The static copy is on screen, picking targets. */
  inspecting: boolean;
  /** Findings that are in the draft. */
  queued: ReadonlySet<string>;
}

/**
 * The static copies of an HTML drop: the one on screen in Inspect mode, and one offscreen that
 * checks the layout at each missing width in turn. Shared by the Drops page and the preview
 * beside Chat. Frames report targets and measurements; only the reader's own clicks keep or send.
 */
export class DropReviewController implements ReactiveController {
  visible?: DropReviewFrame;
  checker?: DropReviewFrame;
  /** The offscreen frame's width now. */
  checkWidth = 0;
  readonly checkHeight = CHECK_HEIGHT;
  /** Width the static copy is held at to show a finding; undefined fits the preview. */
  width?: number;
  entries: DropLayoutEntry[] = [];
  readonly selected = new Set<string>();
  drawerOpen = true;
  /** What the last reveal found, when it was not simply shown. */
  notice = '';
  /** A stale note whose target has one verified match in this version. */
  reattach?: { noteId: string; target: DropDomTarget };

  private needs: DropReviewNeeds = {
    scope: '',
    active: false,
    inspecting: false,
    queued: new Set(),
  };
  private subject = { scope: '', id: '', sha256: '' };
  private storageKey = '';
  private visibleReported = false;
  private visibleWidth = 0;
  private readonly checks = new Map<number, DropCheckState>();
  private checkTimer?: ReturnType<typeof setTimeout>;
  private refs = 0;
  private pending?: { ref: number; target: DropDomTarget; staleNote?: string };

  constructor(
    private readonly host: LitElement,
    private readonly onPick: (target: DropDomTarget) => void,
  ) {
    host.addController(this);
  }

  hostConnected(): void {
    window.addEventListener('message', this.onMessage);
    window.addEventListener('storage', this.onStorage);
  }

  hostDisconnected(): void {
    window.removeEventListener('message', this.onMessage);
    window.removeEventListener('storage', this.onStorage);
    this.closeFrames();
  }

  /** The gateway's key for this drop's record, so a send can settle it after the drop changed. */
  get recordKey(): string {
    return this.storageKey;
  }

  /** Follows the previewed drop and the notes around it; opens and closes frames to match. */
  sync(needs: DropReviewNeeds): void {
    this.needs = needs;
    const { drop, scope } = needs;
    const { id = '', sha256 = '' } = drop ?? {};
    const before = this.subject;
    const sameDrop = before.scope === scope && before.id === id;
    if (!sameDrop || before.sha256 !== sha256) {
      this.subject = { scope, id, sha256 };
      this.changeDrop(sameDrop);
    }
    if (!drop || !this.host.isConnected) return;
    if (needs.inspecting && !this.visible) this.openVisible(drop);
    if (!needs.inspecting && this.visible) this.closeVisible();
    this.checkNext(drop);
  }

  get rows(): DropFindingRow[] {
    const version = this.needs.drop?.sha256 ?? '';
    return this.entries
      .map((entry) => ({
        entry,
        status: dropFindingStatus(entry, version, this.needs.queued),
        unverified: dropFindingVersion(entry) !== version,
      }))
      .sort((a, b) => a.entry.finding.width - b.entry.finding.width);
  }

  /** The drawer shows while annotating, and afterwards while a finding is still being followed. */
  get drawerShown(): boolean {
    if (!this.needs.drop) return false;
    return (
      this.needs.active ||
      this.rows.some(({ status }) => ['queued', 'sent', 'resolved'].includes(status))
    );
  }

  /** Each width to check on this version, and how far that is. */
  get widths(): Array<{ width: number; state: DropCheckState }> {
    return this.wanted().map((width) => ({ width, state: this.checks.get(width) ?? 'checking' }));
  }

  /** Shows a target in the static copy, at the width a finding was measured at. */
  reveal(target: DropDomTarget, options: { width?: number; staleNote?: string } = {}): void {
    if (options.width) this.width = options.width;
    this.notice = '';
    this.reattach = undefined;
    this.pending = { ref: ++this.refs, target, staleNote: options.staleNote };
    this.host.requestUpdate();
    void this.sendReveal();
  }

  fit(): void {
    this.width = undefined;
    this.host.requestUpdate();
  }

  toggleDrawer(): void {
    this.drawerOpen = !this.drawerOpen;
    this.host.requestUpdate();
  }

  select(key: string, on: boolean): void {
    if (on) this.selected.add(key);
    else this.selected.delete(key);
    this.host.requestUpdate();
  }

  /** The selected findings that can still go into the draft; the selection is used up. */
  takeSelected(): DropLayoutEntry[] {
    const taken = this.rows
      .filter(({ entry, status }) => this.selected.has(entry.key) && status !== 'queued')
      .map(({ entry }) => entry);
    this.selected.clear();
    return taken;
  }

  /** Hides a finding on this version only; a resolved one is done and leaves the record. */
  dismiss(key: string): void {
    const version = this.needs.drop?.sha256;
    if (!version) return;
    this.selected.delete(key);
    this.keep(
      this.entries.flatMap((entry) => {
        if (entry.key !== key) return [entry];
        return entry.resolvedSha ? [] : [{ ...entry, dismissedSha: version }];
      }),
    );
  }

  restoreDismissed(): void {
    this.keep(this.entries.map(({ dismissedSha: _hidden, ...entry }) => entry));
  }

  /** Runs the checks that could not finish again. */
  recheck(): void {
    for (const [width, state] of this.checks) if (state !== 'complete') this.checks.delete(width);
    if (this.visible?.error) this.closeVisible();
    this.host.requestUpdate();
  }

  /** Records a confirmed send, also when another drop is on screen by then. */
  markSent(recordKey: string, sent: ReadonlyMap<string, string>): void {
    if (sent.size === 0) return;
    if (recordKey === this.storageKey) {
      this.keep(markDropFindingsSent(this.entries, sent));
      return;
    }
    if (!recordKey) return;
    const entries = parseDropLayoutEntries(getBrowserLocalStorage()?.getItem(recordKey));
    this.save(recordKey, markDropFindingsSent(entries, sent));
  }

  private changeDrop(sameDrop: boolean): void {
    const { scope, id } = this.subject;
    this.closeFrames();
    this.checks.clear();
    this.selected.clear();
    this.pending = undefined;
    this.reattach = undefined;
    this.notice = '';
    if (!sameDrop) this.width = undefined;
    this.storageKey = id && scope ? dropLayoutStorageKey(scope, id) : '';
    if (this.storageKey)
      this.entries = parseDropLayoutEntries(getBrowserLocalStorage()?.getItem(this.storageKey));
    else if (!sameDrop) this.entries = [];
  }

  /** The standard widths, then the width of every finding still followed. */
  private wanted(): number[] {
    const followed = this.rows
      .filter(({ status }) => status === 'queued' || status === 'sent')
      .map(({ entry }) => entry.finding.width);
    return [...new Set<number>([...DROP_LAYOUT_WIDTHS, ...followed])].slice(0, WIDTHS_MAX);
  }

  /** One offscreen frame does the missing widths in turn, after the frame on screen reported. */
  private checkNext(drop: DropVersion): void {
    const missing = this.wanted().filter((width) => !this.checks.has(width));
    const waiting = this.visible && !this.visibleReported && !this.visible.error;
    if (!this.drawerShown || missing.length === 0) {
      this.closeChecker();
      return;
    }
    if (waiting && !this.checker) return;
    if (this.checker?.error) {
      for (const width of missing) this.checks.set(width, 'time');
      this.closeChecker();
      return;
    }
    if (this.checker && missing.includes(this.checkWidth)) return;
    this.checkWidth = missing[0];
    clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => {
      this.checks.set(this.checkWidth, 'time');
      this.closeChecker();
      this.host.requestUpdate();
    }, CHECK_MS);
    this.checker ??= new DropReviewFrame(drop, {
      changed: () => this.host.requestUpdate(),
      open: (frame) => frame.mode('off'),
      event: (event) => {
        // Only the width asked for: a report of the frame on its way there is not a check.
        if (event.kind === 'layout' && event.report.width === this.checkWidth)
          this.record(event.report);
      },
    });
  }

  private openVisible(drop: DropVersion): void {
    this.visible = new DropReviewFrame(drop, {
      changed: () => this.host.requestUpdate(),
      open: (frame) => {
        frame.mode('inspect');
        void this.sendReveal();
      },
      event: (event) => this.onVisible(event),
    });
  }

  private onVisible(event: DropReviewEvent): void {
    if (event.kind === 'layout') {
      this.visibleReported = true;
      this.visibleWidth = event.report.width;
      this.record(event.report);
    } else if (event.cause === 'pick') this.onPick(event.target);
    else this.onRevealed(event);
  }

  private onRevealed(event: Extract<DropReviewEvent, { cause: 'reveal' }>): void {
    if (!this.pending || event.ref !== this.pending.ref) return;
    const { staleNote } = this.pending;
    this.pending = undefined;
    if (staleNote && event.target) this.reattach = { noteId: staleNote, target: event.target };
    else if (event.match === 'missing') this.notice = 'Not found in this version.';
    else if (staleNote) this.notice = 'No single match in this version.';
    this.host.requestUpdate();
  }

  private record(report: DropLayoutReport): void {
    const version = this.needs.drop?.sha256;
    if (!version) return;
    this.checks.set(report.width, report.reason ?? 'complete');
    const widths = new Set([...this.wanted(), this.visibleWidth]);
    const { queued } = this.needs;
    this.keep(applyDropLayoutReport(this.entries, { report, version, queued, widths }));
  }

  private keep(entries: DropLayoutEntry[]): void {
    this.entries = entries;
    this.save(this.storageKey, entries);
    this.host.requestUpdate();
  }

  private save(key: string, entries: readonly DropLayoutEntry[]): void {
    const storage = getBrowserLocalStorage();
    if (!key || !storage) return;
    try {
      if (entries.length === 0) storage.removeItem(key);
      else storage.setItem(key, JSON.stringify(entries));
    } catch (error) {
      // The findings stay in this view, so only their saving failed; the reader is told.
      const reason = error instanceof Error ? error.message : String(error);
      this.notice = `Findings are not saved in this browser: ${reason}`;
    }
  }

  /** After the frame has its new width: the copy follows its target through the reflow. */
  private async sendReveal(): Promise<void> {
    await this.host.updateComplete;
    if (this.pending && this.visible?.open)
      this.visible.reveal(this.pending.ref, this.pending.target);
  }

  private closeVisible(): void {
    this.visible?.close();
    this.visible = undefined;
    this.visibleReported = false;
    this.visibleWidth = 0;
    this.width = undefined;
  }

  private closeChecker(): void {
    clearTimeout(this.checkTimer);
    this.checker?.close();
    this.checker = undefined;
    this.checkWidth = 0;
  }

  private closeFrames(): void {
    const { width } = this;
    this.closeVisible();
    this.closeChecker();
    this.width = width;
  }

  private readonly onMessage = (event: MessageEvent): void => {
    const frame = (name: string) =>
      this.host.renderRoot.querySelector<HTMLIFrameElement>(`iframe[data-review="${name}"]`);
    this.visible?.accept(event, frame('visible'));
    this.checker?.accept(event, frame('checker'));
  };

  /** Another tab changed this drop's record: show it, so neither tab overwrites the other. */
  private readonly onStorage = (event: StorageEvent): void => {
    if (!this.storageKey || event.key !== this.storageKey) return;
    this.entries = parseDropLayoutEntries(event.newValue);
    this.host.requestUpdate();
  };
}
