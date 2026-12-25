import type { SessionWorkLinkItem } from '../client-cache/session-control-plane-view.js';
import type { SlotStatus } from '../contracts/slots.js';
import type { DropItem } from '../rpc/clip.js';
import type { NativeSessionInfo } from '../rpc/native-session.js';
import {
  nativeSessionPrKey,
  type NativeSessionPrLink,
  type NativeSessionWorkLinks,
} from '../rpc/native-session-links.js';
import type { NativeSessionObservableWork } from '../rpc/native-session-observable-work.js';
import type { NativeSessionWorkDetail } from '../rpc/native-session-work-detail.js';
import { isSlotEligibleForManualSession } from '../rpc/slot-manual.js';

import { workDetailIsCurrent, workProofPill } from './work-inspector.js';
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

/** `owner/repo#7` or its URL: the number is of that repository alone. Matched from the word's start, so a
 * long one is read once. */
const QUALIFIED_PR = /(?<![\w.-])[\w.-]+\/[\w.-]+(?:\/pull\/|#)\d+/g;

function dropWords({ kind, label, title, slug, tags, text }: DropItem): string {
  const body = kind === 'artifact' ? '' : text.slice(0, DROP_TEXT_MAX);
  return [label, title, slug, ...(tags ?? []), body].filter(Boolean).join('\n');
}

function namesPr(
  words: string,
  { host, repo, number }: NativeSessionPrLink,
  onlyOne: boolean,
): boolean {
  // The whole `owner/repo`, on its own or in a URL of its host: `other-acme/app#7` names another.
  const own = `(?<![\\w./-])(?:(?:https?://)?${escaped(host)}/)?${escaped(repo)}`;
  if (new RegExp(`${own}(?:/pull/|#)${number}(?!\\d)`, 'i').test(words)) return true;
  // A bare number says nothing once two linked repositories have a PR of that number.
  const bare = words.replace(QUALIFIED_PR, ' ');
  return onlyOne && new RegExp(`(?:^|[^\\w/])(?:#|pr[ _-]?#?)${number}(?!\\d)`, 'im').test(bare);
}

/**
 * The branch the unit's verdict is about. A detail older than the row, or one the host has since
 * seen on another branch, says nothing about it.
 */
export function workBranch(
  { cwdGit }: Pick<NativeSessionInfo, 'cwdGit'>,
  work: NativeSessionObservableWork,
  detail: NativeSessionWorkDetail | undefined,
): string | undefined {
  const branch = detail && workDetailIsCurrent(work, detail) ? detail.git?.branch : undefined;
  return cwdGit?.branch && cwdGit.branch !== branch ? undefined : branch;
}

/** The one PR of this branch. Two of them, like a merged and a reopened one, name neither. */
function prOfBranch(
  prs: readonly NativeSessionPrLink[],
  repo: string | undefined,
  branch: string | undefined,
): NativeSessionPrLink | undefined {
  if (!repo || !branch) return undefined;
  const found = prs.filter(
    (pr) => pr.repo.toLowerCase() === repo.toLowerCase() && pr.branch === branch,
  );
  return found.length === 1 ? found[0] : undefined;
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
  /** From `workBranch`: without it the verdict stands under no PR. */
  branch: string | undefined,
): Map<string, WorkPrEvidence<T>> {
  const prs = links?.prs ?? [];
  const words = new Map<string, string>();
  for (const drop of drops ?? []) {
    const text = dropWords(drop);
    if (drop.slug && !words.has(drop.slug)) words.set(drop.slug, text);
    words.set(drop.id, text);
  }
  const proved = prOfBranch(prs, links?.repo, branch);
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
            const text = words.get(id);
            // Not loaded, or gone: nobody can say which PR it is about.
            if (text === undefined) return false;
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
      pr?: { repo: string; number: number };
      /** The branch to check out where no PR stands for it. Absent on the default branch. */
      branch?: string;
    };

/** A slot of the project that can be taken now. */
export const freeProjectSlot = (
  slots: readonly SlotStatus[] | undefined,
  project: string,
): string | undefined =>
  slots?.find((slot) => slot.project === project && isSlotEligibleForManualSession(slot))?.slot;

const DEFAULT_BRANCHES: ReadonlySet<string> = new Set(['main', 'master', 'HEAD']);
/** A detached checkout reports its short commit where the branch would be. */
const COMMIT = /^[0-9a-f]{7,40}$/;

export function workSlotTarget(
  session: Pick<NativeSessionInfo, 'project' | 'workLinks' | 'cwdGit'>,
  links: NativeSessionWorkLinks | undefined = session.workLinks,
  unitBranch?: string,
): WorkSlotTarget | undefined {
  const { project, cwdGit } = session;
  if (!project) return undefined;
  if (project.slotId) return { kind: 'slot', slotId: project.slotId };
  // What is checked out now, before what a link once said.
  const branch = unitBranch ?? cwdGit?.branch ?? links?.branch;
  const repo = project.repo ?? links?.repo;
  const own = (links?.prs ?? []).filter(
    (pr) => !pr.finished && pr.repo.toLowerCase() === repo?.toLowerCase(),
  );
  // A PR of another branch is other work, and of several unnamed ones none can be picked.
  const named = own.filter((link) => branch && link.branch === branch);
  const [sole, ...others] = named.length ? named : own.filter((link) => !link.branch);
  if (sole && !others.length)
    return {
      kind: 'project',
      project: project.id,
      pr: { repo: sole.repo, number: sole.number },
    };
  return {
    kind: 'project',
    project: project.id,
    ...(branch && !DEFAULT_BRANCHES.has(branch) && !COMMIT.test(branch) ? { branch } : {}),
  };
}
