import { css, html, LitElement, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import type {
  InteractiveCardTarget,
  InteractiveChoiceCard,
  InteractiveConfirmCard,
  InteractiveDiffCard,
  InteractiveDispatchCard,
  InteractiveMediaCard,
  InteractiveMediaItem,
  InteractiveNavigateCard,
  InteractiveReviewGateCard,
  NativeSessionEvent,
  NativeSessionInfo,
  RunCreateParams,
} from '@farmslot/protocol';
import { createReviewDispatchCatalog } from '@farmslot/review-dispatch';

import '../components/chat/native-interactive-card.js';

import type { NativeInteractiveCardSubmitDetail } from '../components/chat/native-interactive-card.js';
import { renderNativeSessionRequest } from '../components/chat/native-session-request.js';
import { nativeSessionStyles } from '../components/chat/native-session-styles.js';
import { colors, fonts, radii } from '../styles/theme-tokens.js';

const DEV_CATALOG = createReviewDispatchCatalog();

const SINGLE_CHOICE_CARD: InteractiveChoiceCard = {
  version: 1,
  kind: 'choice',
  id: 'dev-choice-single',
  title: 'Choose rollout strategy',
  detail: 'Select how Co-Pilot should validate this fix across your farm nodes.',
  submitLabel: 'Send selection',
  questions: [
    {
      id: 'strategy',
      prompt: 'Validation track',
      options: [
        {
          label: 'Canary on macpro first',
          description: 'Run tests and live recipe proof on macpro before promoting to fleet.',
          badge: 'Safe',
          recommended: true,
        },
        {
          label: 'Parallel macwork + mini',
          description: 'Run mobile and extension verification concurrently across worker nodes.',
          badge: 'Fast',
        },
        {
          label: 'Static checks only',
          description: 'Skip device recipes and verify typecheck + unit tests only.',
        },
      ],
    },
  ],
};

const MULTI_CHOICE_CARD: InteractiveChoiceCard = {
  version: 1,
  kind: 'choice',
  id: 'dev-choice-multi',
  title: 'Follow-up verification checks',
  detail: 'Pick one or more surfaces and optionally add a custom instruction.',
  submitLabel: 'Apply checks',
  questions: [
    {
      id: 'surfaces',
      prompt: 'Target surfaces',
      multiSelect: true,
      allowCustom: true,
      options: [
        {
          label: 'Command Center UI',
          description: 'Verify Lit components and Dev Harness gallery',
          recommended: true,
        },
        {
          label: 'Companion Mobile',
          description: 'Verify React Native conversation cards and composer delivery',
        },
        {
          label: 'Gateway Co-Pilot',
          description: 'Verify bootstrap brief and card authorization policy',
        },
      ],
    },
  ],
};

const DISPATCH_CARD: InteractiveDispatchCard = {
  version: 1,
  kind: 'dispatch',
  id: 'dev-dispatch-pr',
  title: 'Dispatch PR review run',
  detail: 'Review or adjust runner, model, effort, and target before confirming or launching.',
  project: 'farmslot-farm',
  task: 'deeeed/farmslot#2658',
  flow: 'review-pr',
  machine: 'macpro',
  runner: 'codex',
  model: 'gpt-5.4',
  effort: 'high',
  allowDirectDispatch: true,
};

const NAVIGATE_CARD: InteractiveNavigateCard = {
  version: 1,
  kind: 'navigate',
  id: 'dev-navigate-evidence',
  title: 'Inspect run evidence & live devices',
  detail:
    'Typed semantic deep links resolve cleanly to Web/Desktop hash routes and Companion Expo Router screens without executing side effects.',
  links: [
    {
      label: 'Open run evidence (run-2658)',
      description: 'Inspect recorded screenshots, traces, and visual review claims',
      target: { view: 'run', runId: 'run-2658', tab: 'evidence' },
    },
    {
      label: 'Open live Devices wall',
      description: 'Focus macwork-1:ios-sim-1 and mini-2:android-1 device streams',
      target: { view: 'devices', panes: ['macwork-1:ios-sim-1', 'mini-2:android-1'] },
    },
    {
      label: 'Open slot terminal (macpro-ff-1)',
      description: 'Jump directly to the slot terminal view',
      target: { view: 'slot', slotId: 'macpro-ff-1', tab: 'terminal' },
    },
    {
      label: 'Open PR #2658 in PR Board',
      target: { view: 'pr', repo: 'deeeed/farmslot', number: 2658 },
    },
  ],
};

function makeDevSvgPreview(title: string, subtitle: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="280" viewBox="0 0 480 280"><rect width="480" height="280" fill="#10101e"/><rect x="14" y="14" width="452" height="252" rx="12" fill="#17172b" stroke="${accent}" stroke-width="2"/><text x="32" y="112" fill="#f5f5ff" font-family="monospace" font-size="22" font-weight="700">${title}</text><text x="32" y="146" fill="#9ca3af" font-family="monospace" font-size="14">${subtitle}</text><rect x="32" y="176" width="160" height="28" rx="14" fill="${accent}" fill-opacity="0.2"/><text x="48" y="195" fill="${accent}" font-family="monospace" font-size="12" font-weight="700">DEV FIXTURE PROOF</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

// Minimal valid 1-second 160x90 Baseline H.264 MP4 (faststart) so the Dev Harness video lightbox plays cleanly offline.
const DEV_PLAYABLE_MP4_DATA_URI =
  'data:video/mp4;base64,' +
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAM4bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAmN0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAKAAAABaAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAHbbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAKABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABhm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAUZzdGJsAAAAunN0c2QAAAAAAAAAAQAAAKphdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAKAAWgBIAAAASAAAAAAAAAABFExhdmM2My4xLjEwMiBsaWJ4MjY0AAAAAAAAAAAAAAAAGP//AAAAMGF2Y0MBQsAe/+EAGGdCwB7ZAo35MBEAAAMAAQAAAwAKDxYuSAEABWjLg8sgAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAFxAAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAUAAAgAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAUAAAABAAAAKHN0c3oAAAAAAAAAAAAAAAUAAAK4AAAACwAAAAsAAAAKAAAACgAAABRzdGNvAAAAAAAAAAEAAANoAAAAYXVkdGEAAABZbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAsaWxzdAAAACSpdG9vAAAAHGRhdGEAAAABAAAAAExhdmY2My4xLjEwMgAAAAhmcmVlAAAC6m1kYXQAAAJwBgX//2zcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY1IHIzMjIyIGIzNTYwNWEgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDI1IC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9MyBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MTExIG1lPWhleCBzdWJtZT03IHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTEgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0xIDh4OGRjdD0wIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9MyBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTAgd2VpZ2h0cD0wIGtleWludD0yNTAga2V5aW50X21pbj01IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAQGWIhAR8RigADG/HAAEGaOAycnJycnJycnJ111111111111111111111111111111111111111111111111114AAAAAHQZo4CPg9gAAAAAdBmlQCPg9gAAAABkGaYBDwewAAAAZBmoA/wew=';

const DEV_MEDIA_PREVIEWS: Record<string, string> = {
  'artifacts/before/order-ticket.png': makeDevSvgPreview(
    'Before — Order Ticket',
    'Stale warning overlapped CTA',
    '#f59e0b',
  ),
  'artifacts/after/order-ticket.png': makeDevSvgPreview(
    'After — Order Ticket',
    'Clean spacing & fresh quote badge',
    '#00ff88',
  ),
  'artifacts/after/companion-mobile.png': makeDevSvgPreview(
    'Companion iOS 16 Pro',
    'Horizontal media strip + touch pills',
    '#818cf8',
  ),
  'artifacts/recordings/review-walkthrough.mp4': DEV_PLAYABLE_MP4_DATA_URI,
};

function resolveDevArtifactPreview(item: InteractiveMediaItem): string {
  return (
    DEV_MEDIA_PREVIEWS[item.artifactPath] ??
    (item.kind === 'video'
      ? DEV_PLAYABLE_MP4_DATA_URI
      : makeDevSvgPreview(item.label, item.artifactPath, '#6366f1'))
  );
}

const DEV_BUNDLE_DIGEST = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

const MEDIA_CARD: InteractiveMediaCard = {
  version: 1,
  kind: 'media',
  id: 'dev-media-proof',
  title: 'Captured visual proof — run-2658',
  detail:
    'Thumbnails resolve via authenticated, bundle-pinned gateway artifact URLs in production and a local fixture resolver in the Dev Harness. Video playback is deferred until click.',
  items: [
    {
      kind: 'image',
      label: 'Before — Order ticket',
      caption: 'Banner overlapped primary button on narrow viewport',
      runId: 'run-2658',
      artifactPath: 'artifacts/before/order-ticket.png',
      bundleDigest: DEV_BUNDLE_DIGEST,
    },
    {
      kind: 'image',
      label: 'After — Order ticket',
      caption: 'Spacing corrected; button visible without scrolling',
      runId: 'run-2658',
      artifactPath: 'artifacts/after/order-ticket.png',
      bundleDigest: DEV_BUNDLE_DIGEST,
    },
    {
      kind: 'video',
      label: 'Walkthrough clip',
      caption: 'Deferred playback grant — loads only when opened in lightbox',
      runId: 'run-2658',
      artifactPath: 'artifacts/recordings/review-walkthrough.mp4',
      bundleDigest: DEV_BUNDLE_DIGEST,
    },
  ],
  openTarget: { view: 'run', runId: 'run-2658', tab: 'evidence' },
};

const DIFF_CARD: InteractiveDiffCard = {
  version: 1,
  kind: 'diff',
  id: 'dev-diff-cards',
  title: 'Interactive cards v1.1 patch summary',
  detail: 'Expand any file row to inspect its clamped unified hunk, or open the full diff view.',
  summary: { filesChanged: 4, additions: 318, deletions: 14 },
  files: [
    {
      path: 'packages/protocol/src/interactive-cards.ts',
      additions: 164,
      deletions: 6,
      status: 'modified',
      snippet: [
        '@@ -148,6 +148,14 @@ export interface InteractiveNavigateCard {',
        '   links: InteractiveCardLink[];',
        ' }',
        '+export interface InteractiveMediaItem {',
        "+  kind: 'image' | 'video';",
        '+  label: string;',
        '+  runId: string;',
        '+  artifactPath: string;',
        '+}',
      ].join('\n'),
    },
    {
      path: 'apps/command-center/ui/src/components/chat/native-interactive-card.ts',
      additions: 98,
      deletions: 5,
      status: 'modified',
      snippet: [
        '@@ -1497,4 +1497,8 @@ export class NativeInteractiveCardElement {',
        "     if (card.kind === 'choice') return this.renderChoiceCard(card);",
        "     if (card.kind === 'navigate') return this.renderNavigateCard(card);",
        "+    if (card.kind === 'media') return this.renderMediaCard(card);",
        "+    if (card.kind === 'diff') return this.renderDiffCard(card);",
        "+    if (card.kind === 'review-gate') return this.renderReviewGateCard(card);",
        "+    if (card.kind === 'confirm') return this.renderConfirmCard(card);",
      ].join('\n'),
    },
    {
      path: 'apps/companion/src/features/native-conversation/components/NativeInteractiveCard.tsx',
      additions: 48,
      deletions: 3,
      status: 'modified',
    },
    {
      path: 'packages/protocol/.changes/feat-interactive-cards-v1-1.md',
      additions: 8,
      deletions: 0,
      status: 'added',
    },
  ],
  openTarget: { view: 'run', runId: 'run-2658', tab: 'diff' },
};

const REVIEW_GATE_CARD: InteractiveReviewGateCard = {
  version: 1,
  kind: 'review-gate',
  id: 'dev-review-gate',
  title: 'Human review gate — PR #2658',
  detail:
    'Clicking an action posts your structured decision back to Co-Pilot or opens the run gate — it never silently merges or publishes.',
  runId: 'run-2658',
  decisionId: 'dec-2658',
  bundleDigest: DEV_BUNDLE_DIGEST,
  ticket: 'FS-73',
  costLabel: '$0.53',
  statusBadge: 'human-gating',
  claims: [
    { id: 'ac-1', label: 'Protocol bounds & path traversal checks pass', verdict: 'proven' },
    { id: 'ac-2', label: 'Command Center lightbox & diff hunks', verdict: 'proven' },
    { id: 'ac-3', label: 'Mobile touch ergonomics on Companion', verdict: 'awaiting-review' },
    { id: 'ac-4', label: 'Android cold-start trace', verdict: 'unverified' },
  ],
  media: [
    {
      kind: 'image',
      label: 'After — Order ticket',
      runId: 'run-2658',
      artifactPath: 'artifacts/after/order-ticket.png',
      bundleDigest: DEV_BUNDLE_DIGEST,
    },
    {
      kind: 'image',
      label: 'Companion mobile pass',
      runId: 'run-2658',
      artifactPath: 'artifacts/after/companion-mobile.png',
      bundleDigest: DEV_BUNDLE_DIGEST,
    },
  ],
  openTarget: { view: 'run', runId: 'run-2658', tab: 'evidence' },
  actions: [
    { id: 'approve', label: 'Approve', description: 'Signal approval in chat', tone: 'primary' },
    {
      id: 'request-fix',
      label: 'Request fix',
      description: 'Ask Co-Pilot for follow-up edits',
      tone: 'danger',
    },
    { id: 'hold', label: 'Hold', description: 'Pause gate without publishing', tone: 'neutral' },
  ],
};

const CONFIRM_CARD: InteractiveConfirmCard = {
  version: 1,
  kind: 'confirm',
  id: 'dev-confirm-rebase',
  title: 'Rebase slot macpro-ff-1 onto origin/main',
  detail:
    'Confirming sends your decision (plus any optional note) to the active conversation before running any git mutation.',
  severity: 'warning',
  steps: [
    'Fetch latest origin/main across slot macpro-ff-1',
    'Rebase feat/interactive-cards-media-diff-gate-confirm cleanly',
    'Re-run protocol, Command Center, and Companion tests',
  ],
  confirmLabel: 'Confirm rebase',
  cancelLabel: 'Cancel',
  allowEdit: true,
};

const BLOCKING_QUESTION_EVENT: NativeSessionEvent = {
  sessionId: 'dev-session-1',
  generation: 'dev-gen-1',
  sequence: 12,
  at: '2026-12-02T04:00:00Z',
  type: 'question.requested',
  request: {
    id: 'dev-req-question-1',
    title: 'Clarify migration target',
    detail: 'The runner paused mid-turn (`ADR-057`) and needs your answer to continue editing.',
    questions: [
      {
        id: 'scope',
        prompt: 'Which persistence layer should be migrated first?',
        options: [
          {
            label: 'Client cache store',
            description: 'Update IndexedDB cache schema without changing gateway snapshots',
          },
          {
            label: 'Gateway journal',
            description: 'Persist decision receipts alongside session events on the gateway',
          },
        ],
      },
    ],
  },
};

const DEV_SESSION: NativeSessionInfo = {
  id: 'dev-session-1',
  generation: 'dev-gen-1',
  hostPid: 0,
  runner: 'codex',
  nativeSessionId: 'dev-conv-1',
  ownerPrincipalId: 'dev-operator',
  executionNodeId: 'local',
  accountContextId: 'local-owner',
  cwd: '/workspace/farmslot',
  executable: '',
  version: 'dev',
  mode: 'default',
  accountMode: 'native',
  state: 'waiting',
  model: 'gpt-5.4',
  capabilities: {
    modes: ['default', 'plan'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
  },
};

@customElement('native-interactive-cards-dev')
export class NativeInteractiveCardsDev extends LitElement {
  @state() private resetEpoch = 0;
  @state() private runSeq = 1001;
  @state() private log: string[] = [];
  @state() private blockingAnswered = false;

  static override styles = [
    nativeSessionStyles,
    css`
      :host {
        display: block;
        padding: 20px 24px 48px;
        overflow-y: auto;
        font-family: ${unsafeCSS(fonts.mono)};
        color: ${unsafeCSS(colors.textPrimary)};
      }
      .shell {
        max-width: 1200px;
        margin: 0 auto;
        display: grid;
        gap: 20px;
      }
      .top-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 12px;
        padding-bottom: 12px;
        border-bottom: 1px solid #262642;
      }
      .top-bar h2 {
        margin: 0;
        font-size: ${unsafeCSS(fonts.sizeLg)};
      }
      .subtitle {
        margin: 4px 0 0;
        font-size: ${unsafeCSS(fonts.sizeSm)};
        color: ${unsafeCSS(colors.textSecondary)};
      }
      .grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(460px, 1fr));
        gap: 18px;
        align-items: start;
      }
      .panel {
        background: rgba(14, 14, 24, 0.72);
        border: 1px solid #282846;
        border-radius: ${unsafeCSS(radii.lg)};
        padding: 14px 16px;
        display: grid;
        gap: 10px;
      }
      .panel--wide {
        grid-column: 1 / -1;
      }
      .panel-title {
        margin: 0;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: ${unsafeCSS(colors.accentHover)};
      }
      .log-list {
        margin: 0;
        padding-left: 18px;
        display: grid;
        gap: 4px;
        font-size: 11px;
        color: ${unsafeCSS(colors.textSecondary)};
      }
    `,
  ];

  private record(entry: string): void {
    this.log = [entry, ...this.log].slice(0, 12);
  }

  private handleReset(): void {
    this.resetEpoch += 1;
    this.blockingAnswered = false;
    this.log = [];
  }

  private handleSubmit = (label: string) => (detail: NativeInteractiveCardSubmitDetail) => {
    this.record(`[${label}] reply sent: ${detail.summary}`);
    return true;
  };

  private handleDispatch = async (params: RunCreateParams) => {
    const runId = `run-dev-${this.runSeq++}`;
    this.record(
      `[dispatch] run.create -> ${runId} (${params.project} / ${params.ticketOrPr} / ${params.flowType} / ${params.runner ?? 'default'})`,
    );
    return { runId };
  };

  private handleBlockingAnswer = (form: HTMLFormElement) => {
    const data = new FormData(form);
    const scope = String(data.get('scope') ?? '');
    const custom = String(data.get('free:scope') ?? '').trim();
    this.blockingAnswered = true;
    this.record(`[question.requested] answered: ${custom || scope || '(empty)'}`);
  };

  override render() {
    const epoch = this.resetEpoch;
    return html`<div class="shell" data-reset-epoch=${epoch}>
      <div class="top-bar">
        <div>
          <h2>Native Interactive Cards Showcase</h2>
          <p class="subtitle">
            All <code>farmslot-card</code> kinds, upgraded blocking <code>question.requested</code>,
            and lifecycle states (<code>open</code>, <code>submitted</code>,
            <code>dispatched</code>, <code>dismissed</code>, <code>replaced</code>).
          </p>
        </div>
        <button type="button" class="primary" @click=${this.handleReset}>Reset all cards</button>
      </div>

      <div class="grid">
        <div class="panel">
          <h3 class="panel-title">1. Choice Card — Single Select + Recommended</h3>
          <native-interactive-card
            .card=${{ ...SINGLE_CHOICE_CARD, id: `${SINGLE_CHOICE_CARD.id}-${epoch}` }}
            .discoverModels=${false}
            .onSubmitReply=${this.handleSubmit('choice-single')}
            @card-dismiss=${() => this.record('[choice-single] dismissed locally')}
          ></native-interactive-card>
        </div>

        <div class="panel">
          <h3 class="panel-title">2. Choice Card — Multi-Select + Custom Answer</h3>
          <native-interactive-card
            .card=${{ ...MULTI_CHOICE_CARD, id: `${MULTI_CHOICE_CARD.id}-${epoch}` }}
            .discoverModels=${false}
            .onSubmitReply=${this.handleSubmit('choice-multi')}
            @card-dismiss=${() => this.record('[choice-multi] dismissed locally')}
          ></native-interactive-card>
        </div>

        <div class="panel panel--wide">
          <h3 class="panel-title">
            3. Dispatch Card — Live ReviewDispatchPicker + Confirm in Chat &amp; Dispatch Now
          </h3>
          <native-interactive-card
            .card=${{ ...DISPATCH_CARD, id: `${DISPATCH_CARD.id}-${epoch}` }}
            .modelCatalog=${DEV_CATALOG}
            .discoverModels=${false}
            .onSubmitReply=${this.handleSubmit('dispatch-chat')}
            .onDispatch=${this.handleDispatch}
            @card-dismiss=${() => this.record('[dispatch] dismissed locally')}
          ></native-interactive-card>
        </div>

        <div class="panel">
          <h3 class="panel-title">4. Navigate Card — Typed Semantic Deep Links</h3>
          <native-interactive-card
            .card=${{ ...NAVIGATE_CARD, id: `${NAVIGATE_CARD.id}-${epoch}` }}
            .discoverModels=${false}
            .onNavigate=${(target: InteractiveCardTarget, hash: string) =>
              this.record(`[navigate] ${target.view} -> ${hash} (captured in dev harness)`)}
            @card-dismiss=${() => this.record('[navigate] dismissed locally')}
          ></native-interactive-card>
        </div>

        <div class="panel">
          <h3 class="panel-title">5. Media Card — Authenticated Proof Strip + Lightbox</h3>
          <native-interactive-card
            .card=${{ ...MEDIA_CARD, id: `${MEDIA_CARD.id}-${epoch}` }}
            .discoverModels=${false}
            .resolveArtifactUrl=${resolveDevArtifactPreview}
            .onNavigate=${(target: InteractiveCardTarget, hash: string) =>
              this.record(`[media] ${target.view} -> ${hash} (captured in dev harness)`)}
            @card-dismiss=${() => this.record('[media] dismissed locally')}
          ></native-interactive-card>
        </div>

        <div class="panel panel--wide">
          <h3 class="panel-title">6. Diff Card — Compact Stats + Expandable Unified Hunks</h3>
          <native-interactive-card
            .card=${{ ...DIFF_CARD, id: `${DIFF_CARD.id}-${epoch}` }}
            .discoverModels=${false}
            .onNavigate=${(target: InteractiveCardTarget, hash: string) =>
              this.record(`[diff] ${target.view} -> ${hash} (captured in dev harness)`)}
            @card-dismiss=${() => this.record('[diff] dismissed locally')}
          ></native-interactive-card>
        </div>

        <div class="panel">
          <h3 class="panel-title">
            7. Review Gate Card — Claims, Cost, Thumbnails &amp; Safe Actions
          </h3>
          <native-interactive-card
            .card=${{ ...REVIEW_GATE_CARD, id: `${REVIEW_GATE_CARD.id}-${epoch}` }}
            .discoverModels=${false}
            .resolveArtifactUrl=${resolveDevArtifactPreview}
            .onSubmitReply=${this.handleSubmit('review-gate')}
            .onNavigate=${(target: InteractiveCardTarget, hash: string) =>
              this.record(`[review-gate] ${target.view} -> ${hash} (captured in dev harness)`)}
            @card-dismiss=${() => this.record('[review-gate] dismissed locally')}
          ></native-interactive-card>
        </div>

        <div class="panel">
          <h3 class="panel-title">8. Confirm Card — Severity Accent, Steps &amp; Editable Note</h3>
          <native-interactive-card
            .card=${{ ...CONFIRM_CARD, id: `${CONFIRM_CARD.id}-${epoch}` }}
            .discoverModels=${false}
            .onSubmitReply=${this.handleSubmit('confirm')}
            @card-dismiss=${() => this.record('[confirm] dismissed locally')}
          ></native-interactive-card>
        </div>

        <div class="panel">
          <h3 class="panel-title">9. Blocking Native Runner Request (question.requested)</h3>
          ${renderNativeSessionRequest({
            event: BLOCKING_QUESTION_EVENT,
            disabled: this.blockingAnswered,
            session: DEV_SESSION,
            connected: true,
            answer: this.handleBlockingAnswer,
            respond: (response) => this.record(`[request] respond: ${JSON.stringify(response)}`),
          })}
        </div>

        <div class="panel panel--wide">
          <h3 class="panel-title">
            10. Lifecycle States (Queued, Submitted, Dispatched, Dismissed, Replaced)
          </h3>
          <native-interactive-card
            .card=${SINGLE_CHOICE_CARD}
            .receipt=${{
              phase: 'queued',
              commandId: 'dev-cmd-queued',
              summary: 'Canary on macpro first',
            }}
            .discoverModels=${false}
          ></native-interactive-card>
          <native-interactive-card
            .card=${SINGLE_CHOICE_CARD}
            .receipt=${{ phase: 'submitted', summary: 'Canary on macpro first' }}
            .discoverModels=${false}
          ></native-interactive-card>
          <native-interactive-card
            .card=${DISPATCH_CARD}
            .receipt=${{
              phase: 'dispatched',
              runId: 'run-2658',
              summary: 'farmslot-farm · PR #2658 · review-pr · codex / gpt-5.4 / high',
            }}
            .discoverModels=${false}
            .onSubmitReply=${this.handleSubmit('notify-chat')}
          ></native-interactive-card>
          <native-interactive-card
            .card=${MULTI_CHOICE_CARD}
            .receipt=${{ phase: 'dismissed' }}
            .discoverModels=${false}
          ></native-interactive-card>
          <native-interactive-card
            .card=${DISPATCH_CARD}
            ?superseded=${true}
            .discoverModels=${false}
          ></native-interactive-card>
        </div>

        <div class="panel panel--wide">
          <h3 class="panel-title">Dev Interaction Log</h3>
          ${this.log.length === 0
            ? html`<span class="meta"
                >Click any card option, submit, dispatch, or dismiss to inspect events.</span
              >`
            : html`<ol class="log-list">
                ${this.log.map((item) => html`<li>${item}</li>`)}
              </ol>`}
        </div>
      </div>
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-interactive-cards-dev': NativeInteractiveCardsDev;
  }
}
