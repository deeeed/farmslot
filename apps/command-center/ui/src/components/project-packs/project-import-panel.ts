import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  Events,
  Methods,
  packUrlFromInput,
  PROJECT_ARCHIVE_MAX_BYTES,
  type ProjectImportPlanParams,
  type ProjectOperation,
  type ProjectOperationStepPayload,
  type ProjectUpdatePlanParams,
  viewTextField,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import {
  browserViewState,
  PanelViewBindings,
  viewBinding,
  ViewStateBindings,
} from '../../utils/view-state.js';
import { frontDoorStyles } from '../front-door/front-door-styles.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { type PanelError, panelError, renderImportError } from './import-error.js';
import {
  applyParams,
  FRESH_CHOICES,
  renderProgress,
  renderResult,
  renderReview,
  type ReviewChoices,
} from './import-review.js';
import { projectImportStyles } from './project-import-styles.js';
import {
  applyBlockedBy,
  base64,
  errorHelp,
  newerOperation,
  newOperationId,
  operationTitle,
} from './project-packs-model.js';

const PACK_FIELD = viewTextField('pack');
const REF_FIELD = viewTextField('ref');
const PROJECT_FIELD = viewTextField('project');
const OPERATION_FIELD = viewTextField('operation');
/** The gateway copies an uploaded archive before it answers. */
const REQUEST_TIMEOUT_MS = 60_000;

type PlanSource =
  | Omit<ProjectImportPlanParams, 'step' | 'operationId'>
  | Omit<ProjectUpdatePlanParams, 'step' | 'operationId'>;

/**
 * `#import`: choose a pack, read what it would do, install it. A link only fills the form in; the
 * gateway fetches nothing before Review and installs nothing before the last button.
 */
@customElement('project-import-panel')
export class ProjectImportPanel extends LitElement {
  /** The pack in the address: always a URL without credentials. */
  @state() private pack = '';
  @state() private ref = '';
  @state() private project = '';
  @state() private operationId = '';
  /** What is in the field, which may not be a usable URL yet. */
  @state() private typed = '';
  @state() private archive?: File;
  @state() private projects = '';
  @state() private slots = '';
  @state() private operation?: ProjectOperation;
  @state() private choices: ReviewChoices = FRESH_CHOICES;
  /** Counts the links opened here: two of them can differ in nothing but the form. */
  private links = 0;
  /** The place a request was sent from; its answer counts only there. */
  @state() private sentFrom?: string;
  @state() private error?: PanelError;
  @state() private linkRefused = false;
  private stops: Array<() => void> = [];
  private readonly query = new ResourceQueryController<ProjectOperation>(
    this,
    ({ data }) => {
      if (data?.operationId === this.operationId) this.show(data);
    },
    () => gateway.isGlobalAdmin,
  );
  private readonly form = new PanelViewBindings(this, [
    viewBinding(
      PACK_FIELD,
      () => this.pack,
      (value) => this.openLink(value),
    ),
    viewBinding(
      REF_FIELD,
      () => this.ref,
      (value) => {
        this.links++;
        this.ref = value;
      },
    ),
  ]);
  private readonly step = new ViewStateBindings(this, [
    viewBinding(
      PROJECT_FIELD,
      () => this.project,
      (value) => (this.project = value),
    ),
    viewBinding(
      OPERATION_FIELD,
      () => this.operationId,
      (value) => (this.operationId = value),
    ),
  ]);

  static styles = [frontDoorStyles, projectImportStyles];

  override connectedCallback(): void {
    super.connectedCallback();
    this.stops = [
      gateway.subscribe<ProjectOperationStepPayload>(Events.PROJECT_OPERATION_STEP, this.follow),
      // Steps broadcast while the socket was down are gone.
      gateway.onConnectionChange((state) => {
        if (state === 'connected' && this.operationId) void this.query.retry();
      }),
    ];
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    for (const stop of this.stops) stop();
    this.stops = [];
  }

  protected override willUpdate(changed: Map<PropertyKey, unknown>): void {
    if (!changed.has('operationId')) return;
    if (this.operation?.operationId !== this.operationId) this.operation = undefined;
    this.choices = FRESH_CHOICES;
    this.error = undefined;
    this.query.setQuery(
      this.operationId
        ? resourceQuery(Methods.PROJECT_OPERATION, { operationId: this.operationId })
        : undefined,
    );
  }

  /** A refused address is dropped, never shown: it may hold a token. */
  private openLink(value: string): void {
    this.links++;
    const url = value ? packUrlFromInput(value) : '';
    this.linkRefused = url === undefined;
    this.pack = url ?? '';
    this.typed = this.pack;
    if (url !== value) browserViewState.set(PACK_FIELD, this.pack, 'replace');
  }

  private show(next: ProjectOperation): void {
    this.operation = newerOperation(this.operation, next);
  }

  private follow = (step: ProjectOperationStepPayload): void => {
    const { operation } = this;
    if (!operation || step.operationId !== operation.operationId) return;
    const { state, steps, activity, updatedAt } = step;
    // A new state brings a plan, a result or an error, which the event leaves out.
    if (state !== operation.state) void this.query.retryAfterWrite();
    else if (updatedAt >= operation.updatedAt)
      this.operation = { ...operation, steps, activity, updatedAt };
  };

  private get place(): string {
    const { isConnected, links, project, operationId } = this;
    return [getResourceWorkspaceKey(), isConnected, links, project, operationId].join('\n');
  }

  private get busy(): boolean {
    return this.sentFrom === this.place;
  }

  private async send(work: () => Promise<ProjectOperation>): Promise<void> {
    if (this.busy) return;
    const { place } = this;
    this.sentFrom = place;
    this.error = undefined;
    try {
      const operation = await work();
      if (place !== this.place) return;
      this.operation = newerOperation(this.operation, operation);
      this.operationId = operation.operationId;
    } catch (error) {
      if (place === this.place) this.error = panelError(error);
    } finally {
      if (this.sentFrom === place) this.sentFrom = undefined;
    }
  }

  private plan(read: () => PlanSource | Promise<PlanSource>): Promise<void> {
    return this.send(async () => {
      const source = await read();
      const request = { step: 'plan', operationId: newOperationId() } as const;
      return 'project' in source
        ? gateway.request(Methods.PROJECT_UPDATE, { ...request, ...source }, REQUEST_TIMEOUT_MS)
        : gateway.request(Methods.PROJECT_IMPORT, { ...request, ...source }, REQUEST_TIMEOUT_MS);
    });
  }

  private planImport(claim?: string): void {
    const { archive, ref } = this;
    const url = packUrlFromInput(this.typed);
    if (!archive && !url) {
      this.error = {
        code: 'SOURCE_REFUSED',
        message: 'Enter a repository URL, or owner/repo for GitHub.',
      };
      return;
    }
    if (archive && archive.size > PROJECT_ARCHIVE_MAX_BYTES) {
      this.error = { code: 'PACK_INVALID', message: 'The archive is larger than 10 MiB.' };
      return;
    }
    const words = (text: string) => text.split(/[\s,]+/).filter(Boolean);
    const [projects, slots] = [words(this.projects), words(this.slots)];
    if (!archive && url) this.pack = url;
    void this.plan(async () => ({
      source:
        archive || !url
          ? { kind: 'archive', name: archive!.name, contentBase64: await base64(archive!) }
          : { kind: 'git', url, ...(ref.trim() ? { ref: ref.trim() } : {}) },
      ...(projects.length > 0 ? { projects } : {}),
      ...(slots.length > 0 && !claim ? { slots } : {}),
      ...(claim ? { claim } : {}),
    }));
  }

  private planUpdate(ref = this.ref.trim()): void {
    const { project } = this;
    void this.plan(() => ({ project, ...(ref ? { ref } : {}) }));
  }

  /** Look at the same source again: the earlier plan is out of date or was refused. */
  private reviewAgain(claim?: string): void {
    const { source, kind } = this.operation ?? {};
    if (kind === 'update' && source?.project) {
      this.project = source.project;
      this.planUpdate(source.ref ?? '');
      return;
    }
    if (source?.url) {
      this.typed = source.url;
      this.ref = source.ref ?? '';
      this.archive = undefined;
    }
    if (source?.archive && !this.archive) this.startOver();
    else this.planImport(claim);
  }

  private startOver = (): void => {
    this.operationId = '';
    this.operation = undefined;
  };

  private apply = (): void => {
    const { operation } = this;
    const plan = operation?.plan;
    if (!plan || applyBlockedBy(plan, this.choices)) return;
    const method = plan.kind === 'update' ? Methods.PROJECT_UPDATE : Methods.PROJECT_IMPORT;
    void this.send(() =>
      gateway.request<ProjectOperation>(
        method,
        applyParams(plan, this.choices),
        REQUEST_TIMEOUT_MS,
      ),
    );
  };

  override render() {
    return html`<div class="page">${this.renderStep()}</div>`;
  }

  private renderStep() {
    if (!gateway.isGlobalAdmin && gateway.connectionState === 'connected')
      return html`<p>Only a farm administrator can import or update projects.</p>`;
    if (this.operationId) return this.renderOperation();
    return this.project ? this.renderUpdateForm() : this.renderImportForm();
  }

  private renderImportForm() {
    return html`<form
      data-testid="import-form"
      @submit=${(event: SubmitEvent) => {
        event.preventDefault();
        this.planImport();
      }}
    >
      <h2>Import a farm</h2>
      <p>
        A project pack brings projects, their scripts and slot settings. Review shows all of it;
        nothing is fetched before that.
      </p>
      ${this.linkRefused
        ? html`<p class="error" role="alert" data-testid="import-link-refused">
            That link did not name a usable repository, so the form is empty.
          </p>`
        : nothing}
      <label class="field">
        <span>Git repository</span>
        <input
          name="pack"
          data-testid="import-url"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          placeholder="https://github.com/owner/repo or owner/repo"
          .value=${this.typed}
          ?disabled=${Boolean(this.archive)}
          @input=${this.type((value) => (this.typed = value))}
        />
      </label>
      <label class="field">
        <span>Branch, tag or commit <span class="muted">(optional)</span></span>
        ${this.renderRef()}
      </label>
      <label class="field">
        <span>or an archive <span class="muted">(.zip or .tar.gz, up to 10 MiB)</span></span>
        <input
          type="file"
          data-testid="import-archive"
          accept=".zip,.tar.gz,.tgz"
          @change=${(event: Event) => {
            if (event.currentTarget instanceof HTMLInputElement)
              this.archive = event.currentTarget.files?.[0];
          }}
        />
      </label>
      <details>
        <summary>More options</summary>
        <label class="field">
          <span>Only these projects <span class="muted">(empty: all)</span></span>
          <input .value=${this.projects} @input=${this.type((value) => (this.projects = value))} />
        </label>
        <label class="field">
          <span>Slots <span class="muted">(2, or app=2 web=1; empty: as the pack says)</span></span>
          <input
            data-testid="import-slots"
            .value=${this.slots}
            @input=${this.type((value) => (this.slots = value))}
          />
        </label>
      </details>
      ${this.renderReviewButton()}
    </form>`;
  }

  private renderUpdateForm() {
    return html`<form
      data-testid="update-form"
      @submit=${(event: SubmitEvent) => {
        event.preventDefault();
        this.planUpdate();
      }}
    >
      <h2>Update ${this.project}</h2>
      <p>Review shows what changed since the installed version. Nothing is installed by looking.</p>
      <label class="field">
        <span
          >Follow another branch, tag or commit
          <span class="muted">(optional; HEAD is the default branch)</span></span
        >
        ${this.renderRef()}
      </label>
      ${this.renderReviewButton()}
    </form>`;
  }

  private type(write: (value: string) => void) {
    return (event: Event) => {
      if (event.currentTarget instanceof HTMLInputElement) write(event.currentTarget.value);
    };
  }

  private renderRef() {
    return html`<input
      name="ref"
      data-testid="import-ref"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
      .value=${this.ref}
      ?disabled=${Boolean(this.archive)}
      @input=${this.type((value) => (this.ref = value))}
    />`;
  }

  private renderReviewButton() {
    return html`${renderImportError(this.error)}
      <div class="actions">
        <button class="btn primary" data-testid="import-review" ?disabled=${this.busy}>
          ${this.busy ? 'Starting…' : 'Review'}
        </button>
      </div>`;
  }

  private renderOperation() {
    const { operation } = this;
    if (!operation) {
      const missing = this.query.state.error;
      return missing
        ? html`<h2>This review is not available</h2>
            <p class="error" role="alert" data-testid="operation-missing">${missing.message}</p>
            ${this.renderStartOver('Start again')}`
        : html`<p role="status">Loading…</p>`;
    }
    const { state, plan, result } = operation;
    return html`<div data-testid="import-operation" data-state=${state}>
      <h2>${operationTitle(operation)}</h2>
      ${state === 'planned' && plan
        ? this.renderPlanned(operation, plan)
        : html`${renderProgress(operation)}
          ${state === 'applying'
            ? html`<p class="muted">You can leave this page. The work goes on.</p>`
            : nothing}
          ${result ? renderResult(operation) : nothing}
          ${state === 'failed' ? this.renderFailed(operation.error) : nothing}`}
    </div>`;
  }

  private renderPlanned(operation: ProjectOperation, plan: NonNullable<ProjectOperation['plan']>) {
    const error = this.error ?? operation.error;
    if (plan.upToDate && !operation.source.ref)
      return html`<p data-testid="plan-up-to-date">The newest version is already installed.</p>
        <a class="btn" href="#fleet">Open Fleet</a>`;
    const blocked = applyBlockedBy(plan, this.choices);
    const verb = plan.kind === 'update' ? 'Update' : 'Import';
    return html`${renderReview(plan, this.choices, {
        choose: (choices) => (this.choices = { ...this.choices, ...choices }),
        claim: (project) => this.reviewAgain(project),
      })}
      ${renderImportError(error, operation.source.url)}
      <div class="actions">
        ${error?.code === 'PLAN_STALE'
          ? this.renderReviewAgain()
          : html`<button
              type="button"
              class="btn primary"
              data-testid="import-apply"
              aria-describedby="apply-hint"
              ?disabled=${this.busy || blocked !== undefined}
              @click=${this.apply}
            >
              ${this.busy ? 'Starting…' : verb}
            </button>`}
        ${this.renderStartOver('Cancel')}
        <span id="apply-hint" class="muted">${blocked ?? ''}</span>
      </div>`;
  }

  private renderFailed(error?: PanelError) {
    const edit = errorHelp(error?.code).next === 'edit';
    return html`${renderImportError(this.error ?? error, this.operation?.source.url)}
      <div class="actions">
        ${edit ? nothing : this.renderReviewAgain()}
        ${this.renderStartOver(edit ? 'Change the source' : 'Start over')}
      </div>`;
  }

  private renderReviewAgain() {
    return html`<button
      type="button"
      class="btn primary"
      data-testid="import-review-again"
      ?disabled=${this.busy}
      @click=${() => this.reviewAgain()}
    >
      Review again
    </button>`;
  }

  private renderStartOver(label: string) {
    return html`<button
      type="button"
      class="btn"
      data-testid="import-start-over"
      ?disabled=${this.busy}
      @click=${this.startOver}
    >
      ${label}
    </button>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'project-import-panel': ProjectImportPanel;
  }
}
