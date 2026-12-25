// The branch of a linked PR: from the link, else from the monitor that watches the PR.
import {
  nativeSessionPrKey,
  type NativeSessionWorkLinks,
  type PRMonitor,
  type PRMonitorObservation,
} from '@farmslot/protocol';

interface MonitoredPr {
  config: Pick<PRMonitor['config'], 'pr'>;
  observation?: Pick<PRMonitorObservation, 'repairAccess' | 'state'>;
}

/**
 * Head branches of open PRs. A finished one is no longer the work of its branch, and a fork's branch
 * may only share its name with one of the repository.
 */
export function prBranchIndex(monitors: readonly MonitoredPr[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const { config, observation } of monitors) {
    if (observation?.state !== 'open') continue;
    const { headRepository, headBranch } = observation.repairAccess ?? {};
    if (headBranch && headRepository?.toLowerCase() === config.pr.repo.toLowerCase())
      index.set(nativeSessionPrKey(config.pr), headBranch);
  }
  return index;
}

/** A link made from a bare URL names no branch. */
export function withPrBranches(
  links: NativeSessionWorkLinks | undefined,
  branches: ReadonlyMap<string, string>,
): NativeSessionWorkLinks | undefined {
  if (!links) return undefined;
  const prs = links.prs.map((pr) => {
    const branch = pr.branch ?? branches.get(nativeSessionPrKey(pr));
    return branch ? { ...pr, branch } : pr;
  });
  return { ...links, prs };
}
