import type { Href } from 'expo-router';

import {
  isConcreteRoadmapProject,
  Methods,
  parsePromotionDraftAttachment,
  ROADMAP_UNASSIGNED_PROJECT,
  type RoadmapItem,
  type RoadmapListResult,
  type RoadmapPromoteResult,
  type RoadmapPromotionDraftGetResult,
  type RoadmapPromotionDraftListResult,
  type RoadmapRefineResult,
  type RoadmapSaveResult,
} from '@farmslot/protocol';
import { ideaDraft, promotionSpecs } from '@farmslot/review-dispatch';

import { nativeSessionHref } from '../../lib/sessions-screen';
import { tmuxWorkerRouteParamsFromRef } from '../../lib/tmux-workers';
import { useFilterStore } from '../../store/filters';
import { currentPlanningRead, roadmapPlanningQuery } from '../planning/planning-resources';

import { homeConnection } from './home-connection';

/** Saves an Idea as Captured. No session starts. */
export async function captureIdea(text: string): Promise<RoadmapItem> {
  const draft = ideaDraft(text);
  if (!draft) throw new Error('Type the idea first.');
  const { projects } = useFilterStore.getState().filters;
  const only = projects.length === 1 ? projects[0] : undefined;
  const { item } = await homeConnection().client.request<RoadmapSaveResult>(Methods.ROADMAP_SAVE, {
    item: {
      ...draft,
      project: only && isConcreteRoadmapProject(only) ? only : ROADMAP_UNASSIGNED_PROJECT,
      targetProjects: [],
      stage: 'rough',
      tags: [],
      source: { kind: 'manual' },
    },
  });
  return item;
}

/** Opens the idea's refinement chat, starting one when it has none, and says where it is. */
export async function refineIdea(
  item: RoadmapItem,
  shown: RoadmapListResult | undefined,
): Promise<Href | undefined> {
  const { client, current } = currentPlanningRead(roadmapPlanningQuery, shown);
  const { nativeSession, tmuxWorker } = await client.request<RoadmapRefineResult>(
    Methods.ROADMAP_REFINE,
    { itemId: item.id, expectedHash: item.fileHash, launch: true, transport: 'native' },
    // A chat starts on its node before the gateway answers.
    null,
  );
  if (!current()) return undefined;
  if (nativeSession)
    return nativeSessionHref({
      id: nativeSession.sessionId,
      executionNodeId: nativeSession.executionNodeId,
    });
  // An idea already in refinement in a terminal stays there.
  if (tmuxWorker)
    return {
      pathname: '/terminal/worker',
      params: tmuxWorkerRouteParamsFromRef(tmuxWorker, item.title),
    };
  throw new Error('The refinement chat did not start. Open the idea in Plan to retry.');
}

/** Puts the idea's specs on the dispatch backlog, ready to run. */
export async function promoteIdea(
  item: RoadmapItem,
  shown: RoadmapListResult | undefined,
): Promise<RoadmapPromoteResult> {
  const { client, current } = currentPlanningRead(roadmapPlanningQuery, shown);
  const { drafts } = await client.request<RoadmapPromotionDraftListResult>(
    Methods.ROADMAP_PROMOTION_DRAFT_LIST,
    { itemId: item.id },
  );
  const files = await Promise.all(
    drafts.map(({ path }) =>
      client.request<RoadmapPromotionDraftGetResult>(Methods.ROADMAP_PROMOTION_DRAFT_GET, { path }),
    ),
  );
  if (!current()) throw new Error('The gateway connection changed. Try again.');
  const saved = files.map(({ path, content }) => parsePromotionDraftAttachment(path, content));
  const { specs, problem } = promotionSpecs(item, saved);
  if (problem !== undefined) throw new Error(problem);
  const tags = item.tags ?? [];
  return client.request<RoadmapPromoteResult>(Methods.ROADMAP_PROMOTE, {
    itemId: item.id,
    expectedHash: item.fileHash,
    specs: specs.map(({ project, title, body }) => ({ project, title, body, tags })),
  });
}
