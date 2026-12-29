// Which ignored paths a trial's isolation leaves in its slot's checkout, and which it parks.
import path from 'node:path';

import type { Run } from '@farmslot/protocol';

import {
  getProjectFieldRaw,
  loadProjectVars,
  type ProjectVars,
  resolveProjectTaskDirName,
  type SlotVars,
} from '../core/config.js';
import { workerTaskDirectory } from '../run-engine/worker-task-dir.js';

import type { BlindGitSpec } from './blind-git.js';
import { noRecipeParking } from './no-recipe-checkout.js';
import { isBlindReviewRun, usesEvalTrialCapsule } from './trial-policy.js';

/** Farm-installed agent tooling in a checkout. A reviewer would load it as instructions. */
export const BLIND_AGENT_SKILL_IGNORED = [
  '.agents/skills',
  '.claude/skills',
  '.skills-cache',
  '.cursor/rules',
  '.skills.local',
];

/** Ignored caches a blind trial keeps in place when isolation moves earlier runs' leftovers aside. */
export const DEFAULT_BLIND_KEEP_IGNORED = [
  // Dependency and build caches.
  'node_modules',
  '.yarn/*',
  'ios/Pods',
  'ios/build',
  'android/.gradle',
  'android/build',
  'android/app/build',
  'build',
  'dist',
  // Farm-installed agent tooling, the same for every run.
  ...BLIND_AGENT_SKILL_IGNORED,
  '.tool-versions',
  // Mobile: the deps-setup stamp and local toolchain config. Generated sources
  // move; the stamp's readiness check then reruns yarn setup from the base.
  'temp/farmslot/deps-setup.stamp',
  'ios/.xcode.env.local',
  '.yalc',
  'yalc.lock',
  '.metamask/cache',
];

/** The project's cache list, less the skills in a review trial, plus this run's own task folder when it already exists. */
export async function keptIgnoredPaths(
  run: Run,
  vars: SlotVars,
  retainedProject?: ProjectVars,
): Promise<string[]> {
  const project = retainedProject ?? (await loadProjectVars(run.project));
  const configured = usesEvalTrialCapsule(run.engineState?.evalExperiment?.blind)
    ? getProjectFieldRaw(project.projectJson, 'blind_keep_ignored')
    : undefined;
  return [
    ...(Array.isArray(configured) ? configured.map(String) : DEFAULT_BLIND_KEEP_IGNORED).filter(
      (entry) => !isBlindReviewRun(run) || !BLIND_AGENT_SKILL_IGNORED.includes(entry),
    ),
    ...(run.taskFile
      ? [
          path.posix.relative(
            vars.remoteRepo,
            workerTaskDirectory(
              run.taskFile,
              vars.remoteRepo,
              resolveProjectTaskDirName(project.projectJson),
            ),
          ),
        ]
      : []),
  ];
}

/** Paths isolation parks whole: a broader keep pattern such as `.agents` keeps nothing in them. */
export function wholeParking(run: Pick<Run, 'engineState'>): Pick<BlindGitSpec, 'parkWhole'> {
  const { parkWhole = [] } = noRecipeParking(run);
  const roots = [...parkWhole, ...(isBlindReviewRun(run) ? BLIND_AGENT_SKILL_IGNORED : [])];
  return roots.length ? { parkWhole: roots } : {};
}

/**
 * `park-reinstalled` input that moves skills installed after isolation into the capsule: a project's
 * prepare hooks refresh them. The slot's own copies are parked already and return on restore.
 */
export const reinstalledSkillParking = (
  capsule: string,
): Pick<BlindGitSpec, 'priorWorkDirectory' | 'cleanupRoots' | 'keepIgnored'> => ({
  // Absolute, so the node does not resolve it beside the checkout.
  priorWorkDirectory: `${capsule}/reinstalled-skills`,
  cleanupRoots: BLIND_AGENT_SKILL_IGNORED,
  keepIgnored: [],
});
