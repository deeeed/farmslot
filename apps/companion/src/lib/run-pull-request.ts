// The pull request a run names in its records, and whether the run has published it.
import {
  githubPullUrl,
  monitoredPRUrl,
  parseGitHubPullUrl,
  PR_BOUND_FLOW_TYPES,
  type Run,
} from '@farmslot/protocol';

export interface RunPullRequest {
  number: number;
  url: string;
}

type PullRequestRun = Pick<Run, 'engineState' | 'links' | 'prNumber' | 'prPublications'>;

const fromUrl = (url: string | undefined): RunPullRequest | null => {
  const pr = parseGitHubPullUrl(url);
  return pr && url ? { number: pr.number, url } : null;
};

/** The PR the run or its gate already links. `gate` names the repository of a bare PR number. */
export function runPullRequest(
  run: PullRequestRun,
  gate?: { repo: string | null; prNumber: number | null },
): RunPullRequest | null {
  const publish = run.engineState?.publishGate;
  const adopted = fromUrl(publish?.humanPublicationAdoption?.prUrl);
  if (adopted) return adopted;
  const link = run.links?.find(
    ({ label, url }) => label.toLowerCase() === 'pr' && parseGitHubPullUrl(url),
  );
  const linked = fromUrl(link?.url);
  if (linked) return linked;
  const recorded = run.prPublications?.at(-1)?.pr;
  if (recorded) return { number: recorded.number, url: monitoredPRUrl(recorded) };
  const number = run.prNumber || publish?.prNumber || gate?.prNumber;
  return number && gate?.repo ? { number, url: githubPullUrl({ repo: gate.repo, number }) } : null;
}

/** Whether the run put its PR up, rather than having started from one that existed. */
export function runHasPublishedPr(run: PullRequestRun & Pick<Run, 'flowType'>): boolean {
  const publish = run.engineState?.publishGate;
  if (run.prPublications?.length || publish?.humanPublicationAdoption) return true;
  if (publish?.publicationStatus) return publish.publicationStatus.startsWith('published_');
  // These start from a PR, so the one they name says nothing about publishing.
  if (PR_BOUND_FLOW_TYPES.has(run.flowType) || run.flowType === 'qa') return false;
  return Boolean(run.prNumber || runPullRequest(run));
}
