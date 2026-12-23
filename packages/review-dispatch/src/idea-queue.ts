// The Ideas queue is the roadmap store seen as four stages. Nothing else keeps an Idea.
import {
  isConcreteRoadmapProject,
  parsePromotionDraftsFromRoadmapBody,
  type PromotionDraft,
  type RoadmapItem,
  type RoadmapItemStage,
} from '@farmslot/protocol';

export const IDEA_STAGES = ['captured', 'refining', 'ready', 'dispatched'] as const;
export type IdeaStage = (typeof IDEA_STAGES)[number];

export const IDEA_STAGE_LABELS: Readonly<Record<IdeaStage, string>> = {
  captured: 'Captured',
  refining: 'Refining',
  ready: 'Ready',
  dispatched: 'Dispatched',
};

/** Parked and archived ideas are off the queue; Plan still lists them. */
const STAGE_OF: Readonly<Partial<Record<RoadmapItemStage, IdeaStage>>> = {
  rough: 'captured',
  refining: 'refining',
  refined: 'ready',
  promoted: 'dispatched',
};

export function ideaStage(item: Pick<RoadmapItem, 'stage'>): IdeaStage | undefined {
  return STAGE_OF[item.stage];
}

/** The ideas of each stage, most recently changed first. */
export function ideasByStage(items: readonly RoadmapItem[]): Record<IdeaStage, RoadmapItem[]> {
  const stages: Record<IdeaStage, RoadmapItem[]> = {
    captured: [],
    refining: [],
    ready: [],
    dispatched: [],
  };
  for (const item of [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const stage = ideaStage(item);
    if (stage) stages[stage].push(item);
  }
  return stages;
}

const MAX_IDEA_TITLE = 120;

/** The first line names an Idea; everything typed is kept as its body. */
export function ideaDraft(text: string): { title: string; body: string } | undefined {
  const body = text.trim();
  const line = body.split('\n')[0]?.trim() ?? '';
  if (!line) return undefined;
  const title = line.length > MAX_IDEA_TITLE ? `${line.slice(0, MAX_IDEA_TITLE - 1)}…` : line;
  return { title, body: `${body}\n` };
}

const ACCEPTANCE_CRITERIA = /^##\s+Acceptance Criteria\b/im;

/**
 * What to promote: the drafts refinement saved, those in the idea itself, or the idea whole. The
 * gateway only takes specs with a project and acceptance criteria, so say which is missing first.
 */
export function promotionSpecs(
  item: RoadmapItem,
  saved: readonly PromotionDraft[],
): { specs: PromotionDraft[]; problem?: undefined } | { specs?: undefined; problem: string } {
  const inBody = parsePromotionDraftsFromRoadmapBody(item.body);
  const targets = item.targetProjects?.length ? item.targetProjects : [item.project];
  const whole = targets.map((project) => ({ project, title: item.title, body: item.body }));
  const specs = saved.length ? [...saved] : inBody.length ? inBody : whole;
  if (specs.some((spec) => !isConcreteRoadmapProject(spec.project)))
    return { problem: 'This idea names no project yet. Set one in Plan, then promote it.' };
  if (specs.some((spec) => !ACCEPTANCE_CRITERIA.test(spec.body)))
    return { problem: 'This idea has no acceptance criteria yet. Refine it, then promote it.' };
  return { specs };
}

/** The ideas of the chosen projects, with those no project owns yet. No choice keeps all. */
export function ideasInProjects(
  items: readonly RoadmapItem[],
  projects: readonly string[],
): RoadmapItem[] {
  return items.filter(
    (item) =>
      !projects.length ||
      [item.project, ...(item.targetProjects ?? [])].some((name) => projects.includes(name)) ||
      (!item.targetProjects?.length && !isConcreteRoadmapProject(item.project)),
  );
}
