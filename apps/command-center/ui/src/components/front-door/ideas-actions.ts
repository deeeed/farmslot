import {
  isConcreteRoadmapProject,
  Methods,
  parsePromotionDraftAttachment,
  ROADMAP_UNASSIGNED_PROJECT,
  type RoadmapItem,
  type RoadmapPromoteResult,
  type RoadmapPromotionDraftGetResult,
  type RoadmapPromotionDraftListResult,
  type RoadmapRefineResult,
  type RoadmapSaveResult,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { getState } from '../../state.js';
import { buildHash, navigateHash } from '../../utils/url-state.js';
import { openRefinementSession } from '../shared/refinement-session.js';
import { encodeWorkerRouteParam } from '../terminal/split-view-model.js';

import { ideaDraft, promotionSpecs } from './ideas-model.js';

/** True while this page still shows the farm an answer belongs to. */
function sameFarm(): () => boolean {
  const workspace = getResourceWorkspaceKey();
  const epoch = gateway.connectionEpoch;
  return () => workspace === getResourceWorkspaceKey() && epoch === gateway.connectionEpoch;
}

/** Saves an Idea as Captured. No session starts. */
export async function captureIdea(text: string): Promise<RoadmapItem> {
  const draft = ideaDraft(text);
  if (!draft) throw new Error('Type the idea first.');
  const { projects } = getState().globalFilters;
  const project = projects.length === 1 ? projects[0] : undefined;
  const { item } = await gateway.request<RoadmapSaveResult>(Methods.ROADMAP_SAVE, {
    item: {
      project: project && isConcreteRoadmapProject(project) ? project : ROADMAP_UNASSIGNED_PROJECT,
      targetProjects: [],
      title: draft.title,
      stage: 'rough',
      tags: [],
      source: { kind: 'manual' },
      body: draft.body,
    },
  });
  return item;
}

/** Opens the idea's refinement chat, starting one when it has none. */
export async function refineIdea(item: RoadmapItem): Promise<void> {
  const current = sameFarm();
  const result = await gateway.request<RoadmapRefineResult>(
    Methods.ROADMAP_REFINE,
    { itemId: item.id, expectedHash: item.fileHash, launch: true, transport: 'native' },
    // A chat starts on its node before the gateway answers.
    { timeout: null },
  );
  if (!current()) return;
  const opened = openRefinementSession(result, (worker) =>
    navigateHash(
      buildHash('terminal', new URLSearchParams({ worker: encodeWorkerRouteParam(worker) })),
    ),
  );
  if (!opened)
    throw new Error('The refinement chat did not start. Open the idea in Plan to retry.');
}

async function savedDrafts(item: RoadmapItem) {
  const { drafts } = await gateway.request<RoadmapPromotionDraftListResult>(
    Methods.ROADMAP_PROMOTION_DRAFT_LIST,
    { itemId: item.id },
  );
  const files = await Promise.all(
    drafts.map(({ path }) =>
      gateway.request<RoadmapPromotionDraftGetResult>(Methods.ROADMAP_PROMOTION_DRAFT_GET, {
        path,
      }),
    ),
  );
  return files.map(({ path, content }) => parsePromotionDraftAttachment(path, content));
}

/** Puts the idea's specs on the dispatch backlog, ready to run. */
export async function promoteIdea(item: RoadmapItem): Promise<RoadmapPromoteResult> {
  const { specs, problem } = promotionSpecs(item, await savedDrafts(item));
  if (problem !== undefined) throw new Error(problem);
  return gateway.request<RoadmapPromoteResult>(Methods.ROADMAP_PROMOTE, {
    itemId: item.id,
    expectedHash: item.fileHash,
    specs: specs.map(({ project, title, body }) => ({
      project,
      title,
      body,
      tags: item.tags ?? [],
    })),
  });
}
