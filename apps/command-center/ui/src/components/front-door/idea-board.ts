import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  isConcreteRoadmapProject,
  Methods,
  type RoadmapItem,
  type RoadmapListResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { colors, radii } from '../../styles/theme-tokens.js';
import { shortcutHint } from '../../utils/keyboard-shortcuts-live.js';
import { filterRoadmapItemsByGlobalProjects } from '../roadmap/roadmap-panel-model.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { frontDoorStyles } from './front-door-styles.js';
import { promoteIdea, refineIdea } from './ideas-actions.js';
import { IDEA_STAGE_LABELS, IDEA_STAGES, ideasByStage, type IdeaStage } from './ideas-model.js';

const SHOWN_PER_STAGE = 5;

const EMPTY_STAGE: Readonly<Record<IdeaStage, string>> = {
  captured: 'Nothing captured.',
  refining: 'Nothing in refinement.',
  ready: 'Nothing ready to dispatch.',
  dispatched: 'Nothing dispatched.',
};

const planHref = (item?: RoadmapItem) =>
  `#plan?tab=ideas${item ? `&item=${encodeURIComponent(item.id)}` : ''}`;

/** The Ideas queue: Captured, Refining, Ready, Dispatched. */
@customElement('idea-board')
export class IdeaBoard extends LitElement {
  @property({ attribute: false }) projects: readonly string[] = [];
  @state() private busy?: { id: string; action: 'refine' | 'promote' };
  @state() private failure?: { id: string; text: string };
  @state() private promoted?: { title: string; count: number };
  private readonly list = new ResourceQueryController<RoadmapListResult>(this);

  static styles = [
    frontDoorStyles,
    css`
      :host {
        display: block;
      }
      .stages {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
        gap: 10px;
      }
      h3 {
        display: flex;
        gap: 6px;
        margin: 0 0 6px;
        color: ${unsafeCSS(colors.textSecondary)};
        font-size: inherit;
        font-weight: 600;
      }
      ul {
        display: grid;
        gap: 6px;
        margin: 0;
        padding: 0;
        list-style: none;
      }
      li {
        display: grid;
        gap: 6px;
        padding: 8px 10px;
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-radius: ${unsafeCSS(radii.md)};
        background: ${unsafeCSS(colors.bgCard)};
      }
      .title {
        color: ${unsafeCSS(colors.textPrimary)};
        overflow-wrap: anywhere;
        text-decoration: none;
      }
      .title:hover {
        text-decoration: underline;
      }
      .foot {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      .more {
        display: inline-block;
        margin-top: 6px;
      }
    `,
  ];

  override connectedCallback(): void {
    super.connectedCallback();
    this.list.setQuery(resourceQuery(Methods.ROADMAP_LIST, { includeArchived: false }));
  }

  private async act(action: 'refine' | 'promote', item: RoadmapItem): Promise<void> {
    if (this.busy) return;
    this.busy = { id: item.id, action };
    this.failure = undefined;
    this.promoted = undefined;
    try {
      if (action === 'refine') await refineIdea(item);
      else {
        const { backlogItems } = await promoteIdea(item);
        this.promoted = { title: item.title, count: backlogItems.length };
      }
    } catch (error) {
      this.failure = { id: item.id, text: error instanceof Error ? error.message : String(error) };
    } finally {
      this.busy = undefined;
      void this.list.retry();
    }
  }

  private renderAction(stage: IdeaStage, item: RoadmapItem) {
    if (stage === 'dispatched')
      return html`<a class="btn quiet" href="#plan?tab=queue">Open queue</a>`;
    const action = stage === 'ready' ? 'promote' : 'refine';
    const label = {
      captured: 'Refine in chat',
      refining: 'Continue in chat',
      ready: 'Promote to dispatch',
    }[stage];
    const running = this.busy?.id === item.id && this.busy.action === action;
    return html`<button
      type="button"
      class="btn ${stage === 'ready' ? 'primary' : ''}"
      data-testid=${`idea-${action}`}
      ?disabled=${Boolean(this.busy) || !this.list.actable}
      @click=${() => void this.act(action, item)}
    >
      ${running ? (action === 'promote' ? 'Promoting…' : 'Opening chat…') : label}
    </button>`;
  }

  private renderIdea(stage: IdeaStage, item: RoadmapItem) {
    const project = item.targetProjects?.length ? item.targetProjects.join(', ') : item.project;
    return html`<li data-testid="idea-card" data-idea-stage=${stage} data-idea-id=${item.id}>
      <a class="title" href=${planHref(item)}>${item.title}</a>
      <div class="foot">
        <span class="muted">${isConcreteRoadmapProject(project) ? project : 'No project'}</span>
        ${this.renderAction(stage, item)}
      </div>
      ${this.failure?.id === item.id
        ? html`<div class="error" role="alert">
            ${this.failure.text} <a href=${planHref(item)}>Open in Plan</a>
          </div>`
        : nothing}
    </li>`;
  }

  private renderStage(stage: IdeaStage, items: readonly RoadmapItem[]) {
    const hidden = items.length - SHOWN_PER_STAGE;
    return html`<section data-testid=${`idea-stage-${stage}`}>
      <h3>${IDEA_STAGE_LABELS[stage]} <span class="muted">${items.length}</span></h3>
      ${items.length
        ? html`<ul>
            ${items.slice(0, SHOWN_PER_STAGE).map((item) => this.renderIdea(stage, item))}
          </ul>`
        : html`<p class="muted">${EMPTY_STAGE[stage]}</p>`}
      ${hidden > 0 ? html`<a class="more" href=${planHref()}>${hidden} more in Plan</a>` : nothing}
    </section>`;
  }

  override render() {
    const { data, error } = this.list.state;
    if (!data)
      return html`<p class=${error ? 'error' : 'muted'}>${error?.message ?? 'Reading ideas…'}</p>`;
    const stages = ideasByStage(filterRoadmapItemsByGlobalProjects(data.items, this.projects));
    const { promoted } = this;
    return html`${promoted
      ? html`<p class="notice" role="status">
          “${promoted.title}” is on the dispatch queue as ${promoted.count}
          spec${promoted.count === 1 ? '' : 's'}.
          <a href="#plan?tab=queue">Open queue</a>
        </p>`
      : nothing}
    ${IDEA_STAGES.every((stage) => !stages[stage].length)
      ? html`<p class="muted" data-testid="ideas-empty">
          No ideas yet. Press ${shortcutHint('global.captureIdea')} or type /idea to capture one.
        </p>`
      : html`<div class="stages">
          ${IDEA_STAGES.map((stage) => this.renderStage(stage, stages[stage]))}
        </div>`}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'idea-board': IdeaBoard;
  }
}
