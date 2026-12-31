import { html, nothing, type TemplateResult } from 'lit';

import type { ProjectOperation, ProjectPlan, ProjectPlanFile } from '@farmslot/protocol';

import { commitText, conflictPaths, scriptsToReview } from './project-packs-model.js';

/** The operator's answers to one plan. */
export interface ReviewChoices {
  accepted: boolean;
  /** Conflicting files to take from the pack. */
  replace: ReadonlySet<string>;
  /** Undefined until the operator changes it: the plan says what applies. */
  autoCheck?: boolean;
  allowHook?: boolean;
  setupNow: boolean;
}

export const FRESH_CHOICES: ReviewChoices = {
  accepted: false,
  replace: new Set(),
  setupNow: true,
};

export interface ReviewActions {
  choose(choices: Partial<ReviewChoices>): void;
  claim(project: string): void;
}

const CHANGE_TEXT = {
  add: 'new',
  edit: 'changed',
  delete: 'removed',
  'keep-local': 'yours is kept',
  conflict: 'conflict',
} as const;

function renderTick(field: {
  testId: string;
  checked: boolean;
  label: unknown;
  hint?: string;
  change: (checked: boolean) => void;
}): TemplateResult {
  return html`<label class="tick">
    <input
      type="checkbox"
      data-testid=${field.testId}
      .checked=${field.checked}
      @change=${(event: Event) => {
        if (event.currentTarget instanceof HTMLInputElement)
          field.change(event.currentTarget.checked);
      }}
    />
    <span
      >${field.label}${field.hint
        ? html`<br /><span class="muted">${field.hint}</span>`
        : nothing}</span
    >
  </label>`;
}

function renderDiff(diff: string): TemplateResult {
  const lines = diff.replace(/\n$/, '').split('\n');
  const kind = (line: string) =>
    line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : 'same';
  return html`<pre class="diff" tabindex="0">
${lines.map((line) => html`<span class=${kind(line)}>${line || ' '}</span>`)}</pre
  >`;
}

function renderCommits({ commits }: ProjectPlan) {
  if (commits.length === 0) return nothing;
  return html`<section aria-labelledby="plan-version">
    <h3 id="plan-version">Version</h3>
    <ul>
      ${commits.map(
        (commit) =>
          html`<li>
            ${commit.path === '.' ? commit.url : `${commit.path} (${commit.url})`}
            <span class=${commit.rewritten ? 'error' : 'muted'}>${commitText(commit)}</span>
          </li>`,
      )}
    </ul>
  </section>`;
}

function renderProjects({ projects }: ProjectPlan) {
  return html`<section aria-labelledby="plan-projects">
    <h3 id="plan-projects">Projects</h3>
    <ul>
      ${projects.map(
        ({ name, platform, slots, repoUrl }) =>
          html`<li>
            <strong>${name}</strong>
            <span class="muted"
              >${platform}, ${slots} slot${slots === 1 ? '' : 's'},
              ${repoUrl || 'no repository URL'}</span
            >
          </li>`,
      )}
    </ul>
  </section>`;
}

function renderBlockers({ blockers, claimable }: ProjectPlan, actions: ReviewActions) {
  if (blockers.length === 0) return nothing;
  return html`<section class="box bad" role="alert" data-testid="plan-blockers">
    <h3>This cannot be installed yet</h3>
    <ul>
      ${blockers.map((blocker) => html`<li>${blocker}</li>`)}
    </ul>
    ${claimable.map(
      (name) =>
        html`<button
          type="button"
          class="btn"
          data-testid="plan-claim"
          @click=${() => actions.claim(name)}
        >
          Let this pack own ${name}
        </button>`,
    )}
  </section>`;
}

function renderConflicts(plan: ProjectPlan, choices: ReviewChoices, actions: ReviewActions) {
  const conflicts = plan.files.filter(({ change }) => change === 'conflict');
  if (conflicts.length === 0) return nothing;
  return html`<section class="box bad" data-testid="plan-conflicts">
    <h3>You and the pack changed the same thing</h3>
    <p>To keep yours, stop here and change the file or the pack first. Replacing makes a backup.</p>
    ${conflicts.map(
      ({ path, keys, diff }) =>
        html`<div class="file">
          ${renderTick({
            testId: 'plan-replace',
            checked: choices.replace.has(path),
            label: html`Replace mine: <code>${path}</code>`,
            hint: keys?.length ? `Settings: ${keys.join(', ')}` : undefined,
            change: (checked) => {
              const replace = new Set(choices.replace);
              if (checked) replace.add(path);
              else replace.delete(path);
              actions.choose({ replace });
            },
          })}
          ${diff ? renderDiff(diff) : nothing}
        </div>`,
    )}
  </section>`;
}

function renderScripts(plan: ProjectPlan) {
  const scripts = scriptsToReview(plan);
  const update = plan.kind === 'update';
  const shown = new Set<string>();
  return html`<section aria-labelledby="plan-scripts" data-testid="plan-scripts">
    <h3 id="plan-scripts">${update ? 'Changed scripts' : 'Scripts'}</h3>
    ${scripts.length === 0
      ? html`<p>
          ${update ? 'No script changed since the installed version.' : 'This pack has no scripts.'}
        </p>`
      : html`<p>
          They run on the gateway machine with your user’s full rights. There is no sandbox.
        </p>`}
    ${scripts.map(({ when, command, files }) => {
      // Several hooks often name one file, which needs reading once.
      const fresh = files.filter(({ path }) => !shown.has(path));
      for (const { path } of fresh) shown.add(path);
      return html`<div class="file">
        <span class="muted">${when}</span> <code>${command}</code>
        ${fresh.map(
          ({ path, content }) =>
            html`<details>
              <summary>${path}</summary>
              <pre tabindex="0">${content}</pre>
            </details>`,
        )}
      </div>`;
    })}
  </section>`;
}

function renderFile({ path, change, keys, diff }: ProjectPlanFile) {
  const text = html`<code>${path}</code>
    <span class="muted">${CHANGE_TEXT[change]}${keys?.length ? `: ${keys.join(', ')}` : ''}</span>`;
  return html`<li>
    ${diff
      ? html`<details>
          <summary>${text}</summary>
          ${renderDiff(diff)}
        </details>`
      : text}
  </li>`;
}

function renderFiles(plan: ProjectPlan) {
  const files = plan.files.filter(({ change }) => change !== 'conflict');
  if (files.length === 0) return nothing;
  return html`<section>
    <details data-testid="plan-files">
      <summary>${files.length} file${files.length === 1 ? '' : 's'}</summary>
      <ul>
        ${files.map(renderFile)}
      </ul>
    </details>
  </section>`;
}

function renderOptions(plan: ProjectPlan, choices: ReviewChoices, actions: ReviewActions) {
  if (plan.kind === 'update') return nothing;
  const git = plan.commits.length > 0;
  return html`<section aria-labelledby="plan-options">
    <h3 id="plan-options">After the import</h3>
    ${plan.projects.some(({ slots }) => slots > 0)
      ? renderTick({
          testId: 'plan-setup',
          checked: choices.setupNow,
          label: 'Set up the slots now',
          hint: 'Clones each repository and runs the setup scripts. This can take a while.',
          change: (setupNow) => actions.choose({ setupNow }),
        })
      : nothing}
    ${git
      ? renderTick({
          testId: 'plan-auto-check',
          checked: choices.autoCheck ?? plan.choices.autoCheckUpdates,
          label: 'Check for updates automatically',
          hint: 'It only looks. You review and install each update.',
          change: (autoCheck) => actions.choose({ autoCheck }),
        })
      : nothing}
    ${plan.autoUpdateHook
      ? renderTick({
          testId: 'plan-allow-hook',
          checked: choices.allowHook ?? plan.choices.allowAutoUpdateHook,
          label: 'Let this pack update itself',
          hint: 'Runs the pack’s own hooks.auto_update script on a schedule, without a review.',
          change: (allowHook) => actions.choose({ allowHook }),
        })
      : nothing}
  </section>`;
}

/** Everything a plan would do, and the answers it needs before it can run. */
export function renderReview(plan: ProjectPlan, choices: ReviewChoices, actions: ReviewActions) {
  return html`${plan.pack.description ? html`<p>${plan.pack.description}</p>` : nothing}
  ${renderBlockers(plan, actions)} ${renderConflicts(plan, choices, actions)} ${renderCommits(plan)}
  ${renderProjects(plan)} ${renderScripts(plan)} ${renderFiles(plan)}
  ${plan.notes.map((note) => html`<p class="muted">${note}</p>`)}
  ${renderOptions(plan, choices, actions)}
  ${plan.blockers.length > 0
    ? nothing
    : renderTick({
        testId: 'plan-accept',
        checked: choices.accepted,
        label:
          plan.kind === 'update' && scriptsToReview(plan).length === 0
            ? 'I trust this pack to keep running its scripts as my user'
            : 'I read the scripts and let them run as my user',
        change: (accepted) => actions.choose({ accepted }),
      })}`;
}

/** The apply request for these answers. */
export function applyParams(plan: ProjectPlan, choices: ReviewChoices) {
  const replace = conflictPaths(plan).filter((path) => choices.replace.has(path));
  return {
    step: 'apply' as const,
    operationId: plan.operationId,
    planId: plan.planId,
    acceptScripts: true as const,
    ...(replace.length > 0 ? { overwriteLocal: replace } : {}),
    ...(plan.kind === 'import'
      ? {
          noSetup: !choices.setupNow,
          preferences: {
            ...(choices.autoCheck === undefined ? {} : { autoCheckUpdates: choices.autoCheck }),
            ...(choices.allowHook === undefined ? {} : { allowAutoUpdateHook: choices.allowHook }),
          },
        }
      : {}),
  };
}

export function renderProgress({ steps, activity, state }: ProjectOperation) {
  const running = state === 'planning' || state === 'applying';
  if (steps.length === 0 && !running) return nothing;
  return html`<ol class="steps" aria-live="polite" data-testid="operation-steps">
    ${steps.map(
      ({ label, detail }) =>
        html`<li>
          <span class="dot ok"></span>
          <div>${label} ${detail ? html`<span class="muted">${detail}</span>` : nothing}</div>
        </li>`,
    )}
    ${running
      ? html`<li>
          <span class="dot warn"></span>
          <div>${activity ?? (state === 'planning' ? 'Reading the pack…' : 'Installing…')}</div>
        </li>`
      : nothing}
  </ol>`;
}

export function renderResult({ kind, state, result }: ProjectOperation) {
  if (!result) return nothing;
  const { pack, projects, slots, failures } = result;
  return html`<section
    class="box ${state === 'partial' ? 'bad' : 'good'}"
    data-testid="operation-result"
  >
    <h3>
      ${state === 'partial'
        ? `${pack} is installed, but some slots failed`
        : `${pack} is ${kind === 'update' ? 'up to date' : 'installed'}`}
    </h3>
    ${failures.length > 0
      ? html`<ul>
            ${failures.map((failure) => html`<li class="error">${failure}</li>`)}
          </ul>
          <p>
            Import the same source again to repair it. Setup then runs again for every slot of the
            import.
          </p>`
      : nothing}
    <p>
      ${slots.length > 0 ? `Slots: ${slots.join(', ')}. ` : ''}Settings:
      ${projects.map(
        (name, index) =>
          html`${index ? ', ' : ''}<a href=${`#config/project/${encodeURIComponent(name)}`}
              >${name}</a
            >`,
      )}
    </p>
    <a class="btn primary" href="#fleet">Open Fleet</a>
  </section>`;
}
