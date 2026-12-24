// GitHub's side of ADR-084 on a loopback port: the App, its installation, one organization and its
// people. It checks what GitHub checks (App signature, client secret, PKCE, one-use codes), so a
// gateway that skips a step fails here too.
import {
  createHash,
  createHmac,
  createVerify,
  generateKeyPairSync,
  randomBytes,
} from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { isRecord } from '@farmslot/protocol';

export interface FakeGitHubUser {
  id: number;
  login: string;
  membership: 'active' | 'pending' | 'none';
}

export interface FakePullRequest {
  number: number;
  title: string;
  author: string;
  /** `acme/app` when absent. */
  repo?: string;
  headSha?: string;
}

interface Reply {
  status: number;
  body?: unknown;
  location?: string;
}

/** What the gateway sends for its PR reads when FARMSLOT_GITHUB_FIXTURE_TOKEN holds it. */
export const FIXTURE_TOKEN = 'fixture-only';

const NOT_FOUND: Reply = { status: 404, body: { message: 'Not Found' } };
const UNAUTHORIZED: Reply = { status: 401, body: { message: 'Bad credentials' } };

export class FakeGitHub {
  readonly organization = { id: 9001, login: 'acme' };
  readonly app = { id: 77, clientId: 'Iv23fake', slug: 'farmslot-acme', installationId: 501 };
  readonly clientSecret = randomBytes(20).toString('hex');
  readonly webhookSecret = randomBytes(20).toString('hex');
  readonly privateKey: string;
  private readonly publicKey: string;
  readonly users = new Map<number, FakeGitHubUser>();
  /** Who approves the next sign-in page a browser opens; undefined cancels it. */
  signedInAs: number | undefined;
  installed = true;
  outage = false;
  /** GitHub answers everything except who may read a repository. */
  permissionsDown = false;
  /** Every App manifest an owner confirmed. */
  readonly manifests: unknown[] = [];
  readonly pullRequests: FakePullRequest[] = [];
  /** Repositories by name; everybody in the organization reads one without a reader list. */
  readonly repositories = new Map<string, { id: number; readers?: Set<number> }>([
    ['acme/app', { id: 7001 }],
  ]);
  /** Team slugs and the user ids in them. */
  readonly teams = new Map<string, Set<number>>();
  /** How often each repository's open PRs were listed, which is what a rule scan does. */
  readonly listed = new Map<string, number>();
  readonly requests: string[] = [];
  readonly liveUserTokens = new Map<string, number>();
  private readonly manifestCodes = new Set<string>();
  private readonly installationTokens = new Set<string>();
  private readonly codes = new Map<
    string,
    { userId: number; challenge: string; redirect: string }
  >();
  private readonly server = createServer((req, res) => {
    this.handle(req, res).catch((error: unknown) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  url = '';

  constructor() {
    const keys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    this.privateKey = keys.privateKey;
    this.publicKey = keys.publicKey;
  }

  addUser(id: number, login: string, membership: FakeGitHubUser['membership'] = 'active'): void {
    this.users.set(id, { id, login, membership });
  }

  setMembership(id: number, membership: FakeGitHubUser['membership']): void {
    const user = this.users.get(id);
    if (!user) throw new Error(`No fake GitHub user ${id}`);
    user.membership = membership;
  }

  async listen(port = 0): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Fake GitHub has no port');
    this.url = `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Delivers an App webhook the way GitHub does; `secret` signs a forged one. */
  deliver(
    gateway: string,
    event: string,
    payload: Record<string, unknown>,
    secret = this.webhookSecret,
  ): Promise<Response> {
    const body = JSON.stringify({
      installation: { id: this.app.installationId },
      organization: this.organization,
      ...payload,
    });
    return fetch(`${gateway}/webhook/github-app`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': event,
        'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      body,
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.url);
    this.requests.push(`${req.method} ${url.pathname}`);
    if (this.outage) {
      req.socket.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString();
    const form = req.headers['content-type']?.startsWith('application/x-www-form-urlencoded');
    const body: unknown = form
      ? Object.fromEntries(new URLSearchParams(text))
      : text && JSON.parse(text);
    const reply = this.reply(req, url, isRecord(body) ? body : {});
    res.writeHead(reply.status, {
      ...(reply.location ? { Location: reply.location } : {}),
      ...(reply.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    });
    res.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
  }

  private reply(req: IncomingMessage, url: URL, body: Record<string, unknown>): Reply {
    const { pathname } = url;
    const token = req.headers.authorization?.replace(/^(?:Bearer|Basic|token) /iu, '') ?? '';
    const registration = this.registrationReply(req.method, url, body);
    if (registration) return registration;
    if (pathname === '/graphql') return this.pullRequestReply(body);
    if (pathname === '/login/oauth/authorize') return this.authorize(url.searchParams);
    if (pathname === '/login/oauth/access_token') return this.exchange(body);
    if (pathname === '/user') {
      if (token === FIXTURE_TOKEN) return { status: 200, body: { id: 1, login: 'fixture' } };
      const user = this.users.get(this.liveUserTokens.get(token) ?? 0);
      return user ? { status: 200, body: { id: user.id, login: user.login } } : UNAUTHORIZED;
    }
    if (pathname === `/applications/${this.app.clientId}/token` && req.method === 'DELETE') {
      const expected = Buffer.from(`${this.app.clientId}:${this.clientSecret}`).toString('base64');
      if (token !== expected) return UNAUTHORIZED;
      this.liveUserTokens.delete(String(body.access_token));
      return { status: 204 };
    }
    if (pathname === '/app' || pathname.startsWith('/app/') || pathname.endsWith('/installation'))
      return this.appReply(req.method, pathname, token);
    if (!this.installed || !this.installationTokens.has(token)) return UNAUTHORIZED;
    return this.membershipReply(pathname);
  }

  /** The manifest page an owner confirms, its one-use code, and the App's install page. */
  private registrationReply(
    method: string | undefined,
    url: URL,
    body: Record<string, unknown>,
  ): Reply | undefined {
    const settings = `/organizations/${this.organization.login}/settings/apps`;
    if (url.pathname === `${settings}/new` && method === 'POST') {
      const manifest: unknown = JSON.parse(String(body.manifest));
      if (!isRecord(manifest)) return { status: 422 };
      this.manifests.push(manifest);
      const code = randomBytes(10).toString('hex');
      this.manifestCodes.add(code);
      const back = new URL(String(manifest.redirect_url));
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      return { status: 302, location: back.toString() };
    }
    if (url.pathname === `${settings}/${this.app.slug}/installations`) {
      this.installed = true;
      return { status: 200, body: {} };
    }
    const code = /^\/app-manifests\/(\w+)\/conversions$/u.exec(url.pathname)?.[1];
    if (!code) return undefined;
    if (!this.manifestCodes.delete(code)) return NOT_FOUND;
    return {
      status: 201,
      body: {
        id: this.app.id,
        slug: this.app.slug,
        client_id: this.app.clientId,
        client_secret: this.clientSecret,
        webhook_secret: this.webhookSecret,
        pem: this.privateKey,
      },
    };
  }

  /** The PR reads of the PRs page and of rule scans, for one repository. */
  private pullRequestReply({ query, variables }: Record<string, unknown>): Reply {
    const text = String(query);
    const asked = isRecord(variables) ? variables : {};
    const nodes = this.pullRequests
      .filter((pr) => (pr.repo ?? 'acme/app') === `${String(asked.owner)}/${String(asked.name)}`)
      .map((pr) => pullRequestNode(pr, this.repositories));
    // The rule engine reads the head again before it uses a PR.
    if (text.includes('node(id:')) {
      const node = this.pullRequests
        .map((pr) => pullRequestNode(pr, this.repositories))
        .find(({ id }) => id === asked.id);
      return { status: 200, body: { data: { node: node ?? null } } };
    }
    const pageInfo = { hasNextPage: false, endCursor: null };
    if (text.includes('pullRequests(')) {
      const repo = `${String(asked.owner)}/${String(asked.name)}`;
      this.listed.set(repo, (this.listed.get(repo) ?? 0) + 1);
    }
    const batch = Object.entries(asked)
      .filter(([name]) => name.startsWith('pr_'))
      .map(([name, number]) => [name, nodes.find((node) => node.number === number) ?? null]);
    const repository = batch.length
      ? Object.fromEntries(batch)
      : text.includes('pullRequests(')
        ? { pullRequests: { nodes, pageInfo } }
        : { pullRequest: nodes.find((node) => [asked.number, asked.pr].includes(node.number)) };
    return { status: 200, body: { data: { repository } } };
  }

  private authorize(query: URLSearchParams): Reply {
    const redirect = query.get('redirect_uri') ?? '';
    const back = new URL(redirect);
    back.searchParams.set('state', query.get('state') ?? '');
    if (this.signedInAs === undefined) back.searchParams.set('error', 'access_denied');
    else {
      const code = randomBytes(10).toString('hex');
      const challenge = query.get('code_challenge') ?? '';
      this.codes.set(code, { userId: this.signedInAs, challenge, redirect });
      back.searchParams.set('code', code);
    }
    return { status: 302, location: back.toString() };
  }

  private exchange(body: Record<string, unknown>): Reply {
    const code = String(body.code);
    const grant = this.codes.get(code);
    this.codes.delete(code);
    const challenge = createHash('sha256').update(String(body.code_verifier)).digest('base64url');
    if (
      !grant ||
      body.client_id !== this.app.clientId ||
      body.client_secret !== this.clientSecret ||
      body.redirect_uri !== grant.redirect ||
      challenge !== grant.challenge
    )
      return { status: 200, body: { error: 'bad_verification_code' } };
    const token = `ghu_${randomBytes(16).toString('hex')}`;
    this.liveUserTokens.set(token, grant.userId);
    return { status: 200, body: { access_token: token, token_type: 'bearer' } };
  }

  private appReply(method: string | undefined, pathname: string, token: string): Reply {
    if (!this.signedByApp(token)) return UNAUTHORIZED;
    const { id, slug, clientId, installationId } = this.app;
    if (pathname === '/app') return { status: 200, body: { id, slug, client_id: clientId } };
    if (!this.installed) return NOT_FOUND;
    const installation = {
      id: installationId,
      account: { ...this.organization, type: 'Organization' },
      permissions: { members: 'read', metadata: 'read', pull_requests: 'read' },
      suspended_at: null,
    };
    if (
      pathname === `/orgs/${this.organization.login}/installation` ||
      pathname === `/app/installations/${installationId}`
    )
      return { status: 200, body: installation };
    if (pathname !== `/app/installations/${installationId}/access_tokens` || method !== 'POST')
      return NOT_FOUND;
    const issued = `ghs_${randomBytes(16).toString('hex')}`;
    this.installationTokens.add(issued);
    return {
      status: 201,
      body: { token: issued, expires_at: new Date(Date.now() + 3600_000).toISOString() },
    };
  }

  private membershipReply(pathname: string): Reply {
    const byId = /^\/user\/(\d+)$/u.exec(pathname);
    if (byId) {
      const user = this.users.get(Number(byId[1]));
      return user ? { status: 200, body: { id: user.id, login: user.login } } : NOT_FOUND;
    }
    if (pathname.startsWith('/repos/')) return this.repositoryReply(pathname);
    const team = /^\/orgs\/[^/]+\/teams\/([^/]+)\/memberships\/([^/]+)$/u.exec(pathname);
    if (team) {
      const person = this.userNamed(team[2]);
      return person && this.teams.get(team[1])?.has(person.id)
        ? { status: 200, body: { state: 'active', role: 'member' } }
        : NOT_FOUND;
    }
    const member = /^\/orgs\/([^/]+)\/memberships\/([^/]+)$/u.exec(pathname);
    const user = this.userNamed(member?.[2]);
    if (!user || member?.[1] !== this.organization.login || user.membership === 'none')
      return NOT_FOUND;
    return {
      status: 200,
      body: {
        state: user.membership,
        organization: this.organization,
        user: { id: user.id, login: user.login },
      },
    };
  }

  private userNamed(login: string | undefined): FakeGitHubUser | undefined {
    return [...this.users.values()].find((entry) => entry.login === login);
  }

  /** A repository's number, and the permission one account has on it. */
  private repositoryReply(pathname: string): Reply {
    const [, , owner, name, collaborators, login] = pathname.split('/');
    const repository = this.repositories.get(`${owner}/${name}`);
    if (!repository) return NOT_FOUND;
    if (collaborators === undefined) return { status: 200, body: { id: repository.id } };
    if (this.permissionsDown) return { status: 502 };
    const user = this.userNamed(login);
    if (!user) return NOT_FOUND;
    const reads = repository.readers
      ? repository.readers.has(user.id)
      : user.membership === 'active';
    return {
      status: 200,
      body: { permission: reads ? 'read' : 'none', user: { id: user.id, login: user.login } },
    };
  }

  private signedByApp(jwt: string): boolean {
    const [header, claims, signature] = jwt.split('.');
    if (!header || !claims || !signature) return false;
    const parsed: unknown = JSON.parse(Buffer.from(claims, 'base64url').toString());
    return (
      isRecord(parsed) &&
      parsed.iss === String(this.app.id) &&
      typeof parsed.exp === 'number' &&
      parsed.exp > Date.now() / 1000 &&
      createVerify('RSA-SHA256')
        .update(`${header}.${claims}`)
        .verify(this.publicKey, signature, 'base64url')
    );
  }
}

function pullRequestNode(pr: FakePullRequest, repositories: FakeGitHub['repositories']) {
  const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
  return {
    id: `PR_${pr.number}`,
    number: pr.number,
    title: pr.title,
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    viewerLatestReview: null,
    viewerLatestReviewRequest: null,
    isDraft: false,
    headRefName: `proof-${pr.number}`,
    headRefOid: pr.headSha ?? String(pr.number).padStart(40, 'a'),
    baseRefName: 'main',
    baseRefOid: 'c'.repeat(40),
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    closedAt: null,
    mergedAt: null,
    author: { login: pr.author, __typename: 'User' },
    repository: { nameWithOwner: pr.repo ?? 'acme/app' },
    baseRepository: { databaseId: repositories.get(pr.repo ?? 'acme/app')?.id },
    statusCheckRollup: { contexts: empty },
    labels: empty,
    comments: empty,
    commits: empty,
    reviewThreads: empty,
    latestOpinionatedReviews: empty,
    reviewRequests: empty,
  };
}
