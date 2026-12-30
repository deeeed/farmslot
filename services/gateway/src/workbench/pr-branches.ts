// What the monitor of a linked PR adds to its link: the branch it lacks, and that it is finished.
import {
  nativeSessionPrKey,
  type NativeSessionPrLink,
  type NativeSessionWorkLinks,
  type PRMonitor,
  type PRMonitorObservation,
  sortNativeSessionPrs,
} from '@farmslot/protocol';

export type MonitoredPrLink = Pick<NativeSessionPrLink, 'branch' | 'finished'>;

interface MonitoredPr {
  config: Pick<PRMonitor['config'], 'pr'>;
  observation?: Pick<PRMonitorObservation, 'repairAccess' | 'state'>;
}

/**
 * Head branches of open PRs, and which are finished. A finished one is no longer the work of its branch, and a fork's branch
 * may only share its name with one of the repository.
 */
export function prBranchIndex(monitors: readonly MonitoredPr[]): Map<string, MonitoredPrLink> {
  const index = new Map<string, MonitoredPrLink>();
  for (const { config, observation } of monitors) {
    if (!observation) continue;
    if (observation.state !== 'open') {
      index.set(nativeSessionPrKey(config.pr), { finished: true });
      continue;
    }
    const { headRepository, headBranch } = observation.repairAccess ?? {};
    if (headBranch && headRepository?.toLowerCase() === config.pr.repo.toLowerCase())
      index.set(nativeSessionPrKey(config.pr), { branch: headBranch });
  }
  return index;
}

/** A link made from a bare URL names no branch. */
export function withPrBranches(
  links: NativeSessionWorkLinks | undefined,
  branches: ReadonlyMap<string, MonitoredPrLink>,
): NativeSessionWorkLinks | undefined {
  if (!links) return undefined;
  const prs = links.prs.map((pr) => ({ ...branches.get(nativeSessionPrKey(pr)), ...pr }));
  return { ...links, prs: sortNativeSessionPrs(prs) };
}
