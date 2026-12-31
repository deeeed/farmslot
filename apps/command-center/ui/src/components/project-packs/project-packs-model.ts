import type {
  PackCheckError,
  ProjectOperation,
  ProjectOperationErrorCode,
  ProjectPlan,
  ProjectPlanCommit,
  ProjectSourceStatus,
} from '@farmslot/protocol';

/** A UUID that also works on a page served over plain HTTP, where `randomUUID` is missing. */
export function newOperationId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** One project of each pack with a newer version upstream. */
export function farmUpdates(projects: readonly ProjectSourceStatus[]): ProjectSourceStatus[] {
  const seen = new Set<string>();
  return projects.filter(({ pack, check }) => {
    if (!pack || check?.state !== 'update-available' || seen.has(pack)) return false;
    seen.add(pack);
    return true;
  });
}

export const shortSha = (sha: string): string => sha.slice(0, 10);

export function versionText({ origin }: ProjectSourceStatus): string {
  if (origin?.archiveSha256) return `archive ${origin.archiveSha256.slice(0, 12)}`;
  return origin?.installedSha ? shortSha(origin.installedSha) : 'not recorded';
}

export function ageText(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ago`;
  return `${Math.floor(minutes / 1440)} days ago`;
}

const CHECK_ERRORS: Record<PackCheckError, string> = {
  offline: 'the repository could not be reached',
  auth: 'the gateway machine may not read the repository',
  'ref-missing': 'the branch or tag is gone',
  timeout: 'the repository did not answer in time',
  refused: 'the recorded URL is no longer accepted; import the pack again',
};

export function checkText({ check }: ProjectSourceStatus, now = Date.now()): string {
  const last = check?.lastCheckedAt ? ageText(check.lastCheckedAt, now) : 'never';
  return check?.error ? `${last}; the last attempt failed: ${CHECK_ERRORS[check.error]}` : last;
}

export function commitText({ from, to, commits, rewritten }: ProjectPlanCommit): string {
  if (!from) return shortSha(to);
  if (from === to) return `${shortSha(to)}, unchanged`;
  const extent = rewritten
    ? ', history was rewritten or a tag moved'
    : commits
      ? `, ${commits} commit${commits === 1 ? '' : 's'}`
      : '';
  return `${shortSha(from)} → ${shortSha(to)}${extent}`;
}

export const conflictPaths = (plan: ProjectPlan): string[] =>
  plan.files.filter(({ change }) => change === 'conflict').map(({ path }) => path);

/** What stops Import, in the words of the button's hint; undefined when nothing does. */
export function applyBlockedBy(
  plan: ProjectPlan,
  choices: { accepted: boolean; replace: ReadonlySet<string> },
): string | undefined {
  if (plan.blockers.length > 0) return 'Solve the problem above first.';
  if (conflictPaths(plan).some((path) => !choices.replace.has(path)))
    return 'Decide about each conflicting file first.';
  return choices.accepted ? undefined : 'Accept the scripts first.';
}

/** An update repeats only the scripts that changed; an import has shown nothing yet. */
export const scriptsToReview = (plan: ProjectPlan) =>
  plan.kind === 'update' ? plan.scripts.filter(({ changed }) => changed) : plan.scripts;

export interface ErrorHelp {
  title: string;
  help: string;
  /** What the main button does next. */
  next: 'retry' | 'edit';
}

const ERROR_HELP: Partial<Record<ProjectOperationErrorCode, ErrorHelp>> = {
  SOURCE_AUTH: {
    title: 'The gateway machine cannot read this repository',
    help: 'Give that machine access through its Git credential helper or SSH agent, then test it there. Farmslot never asks for a token.',
    next: 'retry',
  },
  SOURCE_OFFLINE: {
    title: 'The repository could not be reached',
    help: 'Nothing was changed. Retry when it is online.',
    next: 'retry',
  },
  SOURCE_REFUSED: {
    title: 'This source is not accepted',
    help: 'Use an https:// or git@ repository URL without a username, password or token.',
    next: 'edit',
  },
  REF_MISSING: {
    title: 'The repository has no such branch, tag or commit',
    help: 'Leave the field empty to follow the default branch.',
    next: 'edit',
  },
  PACK_INVALID: {
    title: 'This is not a valid project pack',
    help: 'The pack author has to fix these problems:',
    next: 'edit',
  },
  NAME_TAKEN: { title: 'The name is already taken', help: '', next: 'edit' },
  PLAN_STALE: {
    title: 'Something changed since the review',
    help: 'The installed files or the pack are different now. Review again to see the current plan.',
    next: 'retry',
  },
  PROJECT_BUSY: {
    title: 'The project is in use',
    help: 'Nothing was changed. Retry when the work below has finished.',
    next: 'retry',
  },
  LOCAL_CONFLICT: {
    title: 'A local file conflicts with the pack',
    help: 'Review again and decide about each conflicting file.',
    next: 'retry',
  },
};

export function errorHelp(code: string | undefined): ErrorHelp {
  return (
    Object.entries(ERROR_HELP).find(([known]) => known === code)?.[1] ?? {
      title: 'The operation failed',
      help: '',
      next: 'retry',
    }
  );
}

/** A later answer wins; progress of an earlier step never replaces a finished state. */
export function newerOperation(
  current: ProjectOperation | undefined,
  next: ProjectOperation,
): ProjectOperation {
  return current?.operationId === next.operationId && next.updatedAt < current.updatedAt
    ? current
    : next;
}

export const operationTitle = ({ kind, source, plan }: ProjectOperation): string =>
  kind === 'update'
    ? `Update ${source.project ?? plan?.pack.name ?? 'farm'}`
    : `Import ${plan?.pack.name ?? 'a farm'}`;

export async function base64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  // One call takes a limited number of arguments.
  for (let at = 0; at < bytes.length; at += 0x8000)
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}
