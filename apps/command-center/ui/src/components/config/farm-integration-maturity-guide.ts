import { html, type TemplateResult } from 'lit';

import {
  type ProjectIntegrationCapabilityId,
  type ProjectIntegrationCheck,
  type ProjectIntegrationLevel,
  type ProjectIntegrationLevelKey,
} from '@farmslot/protocol';

export interface MaturityLevelGuideEntry {
  readonly level: ProjectIntegrationLevel;
  readonly key: ProjectIntegrationLevelKey;
  readonly title: string;
  readonly capabilityLabel: string;
  readonly whatItMeans: string;
  readonly efficiencyImpact: string;
}

export interface CapabilityGuideEntry {
  readonly whatItProvides: string;
  readonly whyItHelps: string;
}

export interface MaturityTutorialStep {
  readonly title: string;
  readonly detail: string;
}

export const MATURITY_LEVEL_GUIDE: readonly MaturityLevelGuideEntry[] = [
  {
    level: 1,
    key: 'L1',
    title: 'L1 Basic',
    capabilityLabel: 'Hooks & Slots',
    whatItMeans: 'Project pack, bound slots, and setup/preflight/health/CI hooks exist.',
    efficiencyImpact:
      'Eliminates manual checkout setup and catches broken local environments before an agent burns tokens.',
  },
  {
    level: 2,
    key: 'L2',
    title: 'L2 Recipes',
    capabilityLabel: 'Executable Recipes',
    whatItMeans: 'Hosted recipe provider and executable proof recipes are wired.',
    efficiencyImpact:
      'Agents verify fixes deterministically against live runtimes instead of guessing from static code reads.',
  },
  {
    level: 3,
    key: 'L3',
    title: 'L3 Templates',
    capabilityLabel: 'Templates & Gate',
    whatItMeans:
      'Shared execution templates, verified flow defaults, completion signals, and acceptance gates are active.',
    efficiencyImpact:
      'Standardizes every run checklist and prevents premature "done" handoffs without required proof.',
  },
  {
    level: 4,
    key: 'L4',
    title: 'L4 Retros',
    capabilityLabel: 'Debrief / Retros',
    whatItMeans:
      'Post-run debrief prompt and postRunDebrief: true are enabled across active flows.',
    efficiencyImpact:
      'Automatically captures friction, failure root causes, and environment drift after every run without operator effort.',
  },
  {
    level: 5,
    key: 'L5',
    title: 'L5 Full Loop',
    capabilityLabel: 'Learnings v1',
    whatItMeans:
      '# Learnings v1 templates and knowledge destination close the feedback loop (plus optional repo AGENTS.md/CLAUDE.md/skills).',
    efficiencyImpact:
      'Feeds real run learnings back into repo rules and review checklists so the fleet stops repeating the same mistakes.',
  },
];

export const CAPABILITY_GUIDE: Readonly<
  Record<ProjectIntegrationCapabilityId, CapabilityGuideEntry>
> = {
  'hooks-slots': {
    whatItProvides:
      'Project pack validation, bound slots, and setup/preflight/health/CI lifecycle hooks.',
    whyItHelps:
      'Eliminates manual checkout setup and catches broken local environments before an agent burns tokens.',
  },
  recipes: {
    whatItProvides: 'Hosted recipe provider, manifest, doctor check, runner hooks, and recipes.',
    whyItHelps:
      'Lets agents verify fixes deterministically against live runtimes instead of guessing from static code reads.',
  },
  'templates-gate': {
    whatItProvides:
      'Shared execution templates, verified flow defaults, completion signals, and acceptance gates.',
    whyItHelps:
      'Standardizes every run checklist and prevents premature "done" handoffs without required proof.',
  },
  'debrief-retros': {
    whatItProvides: 'Post-run debrief prompt and postRunDebrief: true across active flows.',
    whyItHelps:
      'Automatically captures friction, failure root causes, and environment drift after every run without operator effort.',
  },
  learnings: {
    whatItProvides: '# Learnings v1 template instructions and vars.knowledge_destination.',
    whyItHelps:
      'Feeds real run learnings back into repo rules and review checklists so the fleet stops repeating the same mistakes.',
  },
  'skills-docs': {
    whatItProvides: 'Repo-level AGENTS.md / CLAUDE.md instructions and reusable project skills.',
    whyItHelps:
      'Gives every agent shared repo conventions and workflows on checkout without repeated manual prompting.',
  },
};

export const MATURITY_LEVEL_UP_STEPS: readonly MaturityTutorialStep[] = [
  {
    title: 'Inspect missing checks',
    detail:
      'Hover capability pills or click Details on any farm card to see which hooks, recipes, templates, debriefs, or learnings are missing or partial.',
  },
  {
    title: 'Adopt the next level',
    detail:
      'Click Level up with Co-Pilot (or follow the project-adopt workflow) to inspect projects/<farm>/project.json and wire the missing capability.',
  },
  {
    title: 'Verify the upgrade',
    detail:
      'Click Refresh to re-inspect the pack and confirm the farm badge and capability pills moved up a level.',
  },
];

export function getLevelGuide(level: ProjectIntegrationLevel): MaturityLevelGuideEntry {
  return MATURITY_LEVEL_GUIDE[level - 1] ?? MATURITY_LEVEL_GUIDE[0];
}

export function getCapabilityGuide(id: ProjectIntegrationCapabilityId): CapabilityGuideEntry {
  return CAPABILITY_GUIDE[id];
}

export function formatLevelTooltip(level: ProjectIntegrationLevel): string {
  const entry = getLevelGuide(level);
  const parts: string[] = [
    `${entry.title} (${entry.capabilityLabel}): ${entry.whatItMeans}`,
    `Efficiency: ${entry.efficiencyImpact}`,
  ];
  if (level < 5) {
    const next = getLevelGuide((level + 1) as ProjectIntegrationLevel);
    parts.push(`Next (${next.title}): ${next.whatItMeans} ${next.efficiencyImpact}`);
  } else {
    parts.push('Top maturity level reached — full self-improving feedback loop is active.');
  }
  return parts.join('\n');
}

export function formatCapabilityTooltip(check: ProjectIntegrationCheck): string {
  const guide = getCapabilityGuide(check.id);
  const parts: string[] = [`${check.label} (L${check.targetLevel}): ${check.summary}`];
  if (guide) {
    parts.push(`Provides: ${guide.whatItProvides}`);
    parts.push(`Why it matters: ${guide.whyItHelps}`);
  }
  if (check.present.length > 0) parts.push(`Present: ${check.present.join(', ')}`);
  if (check.missing.length > 0) parts.push(`Missing: ${check.missing.join(', ')}`);
  if (check.detail) parts.push(check.detail);
  return parts.join('\n');
}

export function renderFarmMaturityGuide(
  levelTone: (level: ProjectIntegrationLevel) => string,
): TemplateResult {
  const optionalDocs = CAPABILITY_GUIDE['skills-docs'];

  return html`
    <section
      class="fm-guide"
      data-testid="farm-maturity-guide"
      aria-label="L1 to L5 maturity guide"
    >
      <div class="fm-guide-head">
        <div class="fm-guide-title">L1–L5 Integration Maturity Ladder</div>
        <div class="fm-guide-intro">
          Levels are cumulative: each tier unlocks tighter verification and lower operator overhead
          across all slots bound to a farm.
        </div>
      </div>

      <div class="fm-guide-table-wrap">
        <table class="fm-guide-table" data-testid="farm-maturity-guide-table">
          <thead>
            <tr>
              <th>Level</th>
              <th>What it adds</th>
              <th>What it unlocks &amp; efficiency impact</th>
            </tr>
          </thead>
          <tbody>
            ${MATURITY_LEVEL_GUIDE.map(
              (entry) => html`
                <tr>
                  <td class="fm-guide-level-cell">
                    <span class="fm-level-badge ${levelTone(entry.level)}">${entry.title}</span>
                    <div class="fm-guide-cap-name">${entry.capabilityLabel}</div>
                  </td>
                  <td>${entry.whatItMeans}</td>
                  <td>${entry.efficiencyImpact}</td>
                </tr>
              `,
            )}
            <tr data-testid="farm-maturity-guide-optional-row">
              <td class="fm-guide-level-cell">
                <span class="fm-level-badge muted">Optional</span>
                <div class="fm-guide-cap-name">Docs/Skills</div>
              </td>
              <td>${optionalDocs.whatItProvides}</td>
              <td>${optionalDocs.whyItHelps}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="fm-guide-tutorial" data-testid="farm-maturity-tutorial">
        <div class="fm-guide-tutorial-title">Quick tutorial — how to level up a farm</div>
        <ol class="fm-guide-steps">
          ${MATURITY_LEVEL_UP_STEPS.map(
            (step) => html` <li><strong>${step.title}:</strong> ${step.detail}</li> `,
          )}
        </ol>
      </div>
    </section>
  `;
}
