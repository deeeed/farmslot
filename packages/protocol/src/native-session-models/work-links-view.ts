import type { SessionWorkLinkItem } from '../client-cache/session-control-plane-view.js';
import type { DropItem } from '../rpc/clip.js';
import type { NativeSessionInfo } from '../rpc/native-session.js';
import {
  nativeSessionPrKey,
  type NativeSessionPrLink,
  type NativeSessionWorkLinks,
} from '../rpc/native-session-links.js';
import type { NativeSessionObservableWork } from '../rpc/native-session-observable-work.js';

import { workProofPill } from './work-inspector.js';
import type { WorkTone } from './work-tones.js';

// Which proof and Drops stand under which PR, and where a session continues in a project slot.
// Shared by Command Center and Companion.

/** Said wherever Drops stand near a proof: the node never checked them. */
export const WORK_DROPS_NOTE = 'Attached to this chat. The node did not check them.';

/** How much of a Drop's text is searched for a PR; a longer one names its subject early. */
const DROP_TEXT_MAX = 4_096;

export interface WorkPrEvidence<T> {
  /** The node's verdict on the unit, when this PR is of the branch the unit is on. */
  proof?: { label: string; tone: WorkTone };
  drops: T[];
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The Drop names a PR: `#7`, `PR 7`, `pr-7` or `/pull/7`. */
const ANY_PR = /(?:\/pull\/|#|\bpr[ _-]?#?)\d+/i;

function dropWords({ kind, label, title, slug, tags, text }: DropItem): string {
  const body = kind === 'artifact' ? '' : text.slice(0, DROP_TEXT_MAX);
  return [label, title, slug, ...(tags ?? []), body].filter(Boolean).join('\n');
}

function namesPr(words: string, { repo, number }: NativeSessionPrLink, onlyOne: boolean): boolean {
  if (new RegExp(`${escaped(repo)}(?:/pull/|#)${number}(?!\\d)`, 'i').test(words)) return true;
  // A bare number says nothing once two linked repositories have a PR of that number.
  return onlyOne && new RegExp(`(?:^|[^\\w/])(?:#|pr[ _-]?#?)${number}(?!\\d)`, 'im').test(words);
}

/** The unit's own branch or, without one on the link, the only PR of the session's repository. */
function provedPr(
  { prs, repo, branch }: Pick<NativeSessionWorkLinks, 'prs' | 'repo' | 'branch'>,
  unitBranch = branch,
): NativeSessionPrLink | undefined {
  const own = prs.filter((pr) => !repo || pr.repo.toLowerCase() === repo.toLowerCase());
  const named = own.find((pr) => pr.branch && pr.branch === unitBranch);
  const [sole] = own;
  return named ?? (own.length === 1 && !sole?.branch ? sole : undefined);
}

/**
 * The evidence of each linked PR by its key. A Drop belongs to the PRs it names; one that names
 * none belongs to the session's only PR, and with several PRs to no single one.
 */
export function workPrEvidence<T extends Pick<SessionWorkLinkItem, 'kind' | 'id'>>(
  links: NativeSessionWorkLinks | undefined,
  items: readonly T[],
  drops: readonly DropItem[] | undefined,
  work: NativeSessionObservableWork,
  unitBranch?: string,
): Map<string, WorkPrEvidence<T>> {
  const prs = links?.prs ?? [];
  const words = new Map<string, string>();
  for (const drop of drops ?? []) {
    const text = dropWords(drop);
    if (drop.slug && !words.has(drop.slug)) words.set(drop.slug, text);
    words.set(drop.id, text);
  }
  const proved = links && provedPr(links, unitBranch);
  const proof = workProofPill(work);
  return new Map(
    prs.map((pr) => {
      const onlyOne = prs.filter(({ number }) => number === pr.number).length === 1;
      return [
        nativeSessionPrKey(pr),
        {
          ...(proof && pr === proved ? { proof } : {}),
          drops: items.filter(({ kind, id }) => {
            if (kind !== 'drop') return false;
            const text = words.get(id) ?? '';
            return namesPr(text, pr, onlyOne) || (prs.length === 1 && !ANY_PR.test(text));
          }),
        },
      ];
    }),
  );
}

/** Where a session's work continues: the slot it is in, or a slot of its project. */
export type WorkSlotTarget =
  | { kind: 'slot'; slotId: string }
  | {
      kind: 'project';
      project: string;
      /** `owner/repo#7`, or the branch without a PR. Absent on the default branch. */
      target?: string;
      pr?: { repo: string; number: number };
    };

const DEFAULT_BRANCHES: ReadonlySet<string> = new Set(['main', 'master', 'HEAD']);
/** A detached checkout reports its short commit where the branch would be. */
const COMMIT = /^[0-9a-f]{7,40}$/;

export function workSlotTarget(
  session: Pick<NativeSessionInfo, 'project' | 'workLinks'>,
  links: NativeSessionWorkLinks | undefined = session.workLinks,
): WorkSlotTarget | undefined {
  const { project } = session;
  if (!project) return undefined;
  if (project.slotId) return { kind: 'slot', slotId: project.slotId };
  const repo = project.repo?.toLowerCase();
  const own = (links?.prs ?? []).filter((pr) => !repo || pr.repo.toLowerCase() === repo);
  const branch = links?.branch;
  // Links are kept oldest first, so without a branch to go by the last one is the current work.
  const pr = own.find((link) => link.branch && link.branch === branch) ?? own.at(-1);
  if (pr)
    return {
      kind: 'project',
      project: project.id,
      target: `${pr.repo}#${pr.number}`,
      pr: { repo: pr.repo, number: pr.number },
    };
  return {
    kind: 'project',
    project: project.id,
    ...(branch && !DEFAULT_BRANCHES.has(branch) && !COMMIT.test(branch) ? { target: branch } : {}),
  };
}
