// Which repositories each member may read on GitHub (ADR-084). Members see a repository only after a
// clear "yes" that is less than 15 minutes old: no answer, or an outage that lasts longer, hides it.
import type { GitHubAppApi } from '@farmslot/credential-store';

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

  /** Asks about the pairs whose answer is missing or old. The cost is repositories times members. */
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
    await eachOf([...new Set(pairs.map(({ repo }) => repo))], (repo) => this.identify(api, repo));
    await eachOf(pairs, async ({ repo, user }) => {
      const repository = this.repositories.get(repo.toLowerCase());
      const at = Date.now();
      const allowed = repository && (await api.canReadRepository(repo, user).catch(noAnswer));
      this.attempted(repo, user.id);
      // Without an answer the earlier one keeps its own 15 minutes.
      if (repository && allowed !== undefined)
        this.answers.set(`${repository.id}:${user.id}`, { allowed, at });
    });
  }

  private async identify(api: GitHubAppApi, repo: string): Promise<void> {
    const name = repo.toLowerCase();
    const known = this.repositories.get(name);
    const at = Date.now();
    if (known && at - known.at < REFRESH_MS) return;
    const id = await api.repositoryId(repo).catch(noAnswer);
    if (id !== undefined) this.repositories.set(name, { id, at });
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
