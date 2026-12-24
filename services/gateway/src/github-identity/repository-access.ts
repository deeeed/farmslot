// Which repositories each member may read on GitHub (ADR-084). Members see a repository only after a
// clear "yes" that is less than 15 minutes old: no answer, or an outage that lasts longer, hides it.
import type { GitHubAppApi, GitHubUser } from '@farmslot/credential-store';

export const REPOSITORY_ACCESS_MS = 15 * 60_000;
/** Asked again early, so an answer is replaced before it runs out. */
const REFRESH_MS = 10 * 60_000;
/** GitHub gave no clear answer: how long to wait before asking again. */
const RETRY_MS = 60_000;
const CONCURRENT_CHECKS = 5;

/** A repository as a row or request names it. Without its number nobody can be shown it. */
export interface RepositoryRef {
  repo: string;
  repositoryId?: number;
}

/** The repositories one person's workspace names. */
export interface AccessWanted {
  userId: number;
  repos: readonly string[];
}

interface Answer {
  allowed: boolean;
  at: number;
}

/** GitHub was unreachable or refused the App; neither says anything about access. */
function noAnswer(error: unknown): undefined {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (code !== 'GITHUB_UNAVAILABLE' && code !== 'GITHUB_APP_SECRET_INVALID') throw error;
  return undefined;
}

export class RepositoryAccess {
  /** Repository numbers by name, because a name can move to another repository. */
  private readonly repositories = new Map<string, { id: number; at: number }>();
  /** Answers by repository number and GitHub user number. */
  private readonly answers = new Map<string, Answer>();
  private readonly attempts = new Map<string, number>();
  private readonly logins = new Map<number, string>();

  constructor(private readonly api: () => GitHubAppApi | undefined) {}

  /**
   * Reads memory only: the member methods must not reach GitHub or the disk. The number has to match,
   * or a reused name would show the rows of the repository that had it before.
   */
  canRead({ repo, repositoryId }: RepositoryRef, userId: number): boolean {
    const now = Date.now();
    const repository = this.repositories.get(repo.toLowerCase());
    if (!repository || now - repository.at >= REPOSITORY_ACCESS_MS) return false;
    if (repository.id !== repositoryId) return false;
    const answer = this.answers.get(`${repository.id}:${userId}`);
    return answer !== undefined && answer.allowed && now - answer.at < REPOSITORY_ACCESS_MS;
  }

  /** Whether GitHub was asked at least once; it may have given no answer. */
  wasAsked(repo: string, userId: number): boolean {
    return this.attempts.has(`${repo.toLowerCase()}:${userId}`);
  }

  /** The login GitHub reported last, which a rename changes. */
  login(userId: number): string | undefined {
    return this.logins.get(userId);
  }

  /**
   * Asks about the pairs whose answer is missing or old. The cost is repositories times members, plus
   * two reads for each repository asked about.
   */
  async refresh(wanted: readonly AccessWanted[]): Promise<void> {
    const api = this.api();
    if (!api) return;
    this.forget();
    const due = wanted
      .map(({ userId, repos }) => ({
        userId,
        repos: repos.filter((repo) => this.isDue(repo, userId)),
      }))
      .filter((entry) => entry.repos.length > 0);
    await eachOf(due, async ({ userId, repos: asked }) => {
      const login = await api.currentLogin(userId).catch(noAnswer);
      if (login) this.logins.set(userId, login);
      else for (const repo of asked) this.attempted(repo, userId);
    });
    const pairs = due.flatMap(({ userId, repos: asked }) => {
      const login = this.logins.get(userId);
      return login === undefined
        ? []
        : asked.map((repo) => ({ repo, user: { id: userId, login } }));
    });
    await eachOf([...new Set(pairs.map(({ repo }) => repo))], (repo) =>
      this.askRepository(
        api,
        repo,
        pairs.filter((pair) => pair.repo === repo).map(({ user }) => user),
      ),
    );
  }

  /**
   * GitHub answers permissions by name, so the name is resolved before and after the questions: the
   * answers count only when it was the same repository throughout.
   */
  private async askRepository(api: GitHubAppApi, repo: string, users: GitHubUser[]): Promise<void> {
    const at = Date.now();
    const id = await api.repositoryId(repo).catch(noAnswer);
    const answers: { userId: number; allowed: boolean }[] = [];
    if (id !== undefined)
      await eachOf(users, async (user) => {
        const allowed = await api.canReadRepository(repo, user).catch(noAnswer);
        if (allowed !== undefined) answers.push({ userId: user.id, allowed });
      });
    const same = answers.length > 0 && (await api.repositoryId(repo).catch(noAnswer)) === id;
    for (const user of users) this.attempted(repo, user.id);
    // Without an answer the earlier one keeps its own 15 minutes.
    if (id === undefined || !same) return;
    this.repositories.set(repo.toLowerCase(), { id, at });
    for (const { userId, allowed } of answers) this.answers.set(`${id}:${userId}`, { allowed, at });
  }

  private isDue(repo: string, userId: number): boolean {
    const now = Date.now();
    const attempt = this.attempts.get(`${repo.toLowerCase()}:${userId}`);
    if (attempt === undefined) return true;
    if (now - attempt < RETRY_MS) return false;
    const repository = this.repositories.get(repo.toLowerCase());
    const answer = repository && this.answers.get(`${repository.id}:${userId}`);
    return !repository || !answer || now - Math.min(repository.at, answer.at) >= REFRESH_MS;
  }

  private attempted(repo: string, userId: number): void {
    this.attempts.set(`${repo.toLowerCase()}:${userId}`, Date.now());
  }

  /**
   * Drops what is too old to use, and nothing sooner: a member who reconnects, or a PR that leaves
   * the board and returns, must not make GitHub answer the same question again.
   */
  private forget(): void {
    const oldest = Date.now() - REPOSITORY_ACCESS_MS;
    for (const [name, { at }] of this.repositories)
      if (at <= oldest) this.repositories.delete(name);
    for (const [key, at] of this.attempts) if (at <= oldest) this.attempts.delete(key);
    for (const [key, { at }] of this.answers) if (at <= oldest) this.answers.delete(key);
  }
}

async function eachOf<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item);
  };
  await Promise.all(Array.from({ length: CONCURRENT_CHECKS }, worker));
}
