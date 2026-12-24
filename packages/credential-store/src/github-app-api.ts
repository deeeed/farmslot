// The GitHub App's calls for identity (ADR-084). It signs people in with user tokens, which it
// revokes at once, and reads membership as itself. Only a clear answer about the bound organization
// ever counts as "not a member"; anything else is unknown.
import { createSign, randomBytes } from 'node:crypto';

import { isRecord } from '@farmslot/protocol';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';

import type { GitHubOrganizationBinding } from './external-identities.js';
import type { GitHubAppSecrets } from './github-app-secrets.js';

const REQUEST_TIMEOUT_MS = 10_000;
const INSTALLATION_CACHE_MS = 5 * 60_000;
const TOKEN_MARGIN_MS = 5 * 60_000;

export type MembershipAnswer =
  | { state: 'member'; login: string; eligible: boolean | undefined }
  | { state: 'not-member' }
  | { state: 'unknown'; reason: string };

type InstallationPermission = 'members' | 'metadata';

/** GitHub did not give a usable answer. It says nothing about anybody's membership. */
export class GitHubUnavailableError extends Error {
  readonly code = 'GITHUB_UNAVAILABLE';
}

export interface GitHubInstallation {
  id: number;
  account: { id: number; login: string; type: string };
  permissions: Record<string, string>;
  suspended: boolean;
}

export interface GitHubUser {
  id: number;
  login: string;
}

/**
 * FARMSLOT_GITHUB_API_URL points every GitHub call at a local fixture. Identity accepts only a
 * loopback one, because another host could answer for GitHub about who may sign in.
 */
export function gitHubOrigins(env: NodeJS.ProcessEnv = process.env): { api: string; web: string } {
  const override = env.FARMSLOT_GITHUB_API_URL?.trim();
  if (!override) return { api: 'https://api.github.com', web: 'https://github.com' };
  const { origin, hostname } = new URL(override);
  if (!isLoopbackHost(hostname))
    throw new Error('FARMSLOT_GITHUB_API_URL must be a loopback address for GitHub sign-in.');
  return { api: origin, web: origin };
}

interface GitHubReply {
  status: number;
  body: unknown;
}

async function send(
  url: string,
  init: { method?: string; authorization?: string; body?: Record<string, unknown> } = {},
): Promise<GitHubReply> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: init.method ?? 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Accept: url.endsWith('/login/oauth/access_token')
          ? 'application/json'
          : 'application/vnd.github+json',
        'User-Agent': 'farmslot-gateway',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(init.authorization ? { Authorization: init.authorization } : {}),
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
    text = await response.text();
  } catch {
    // The cause can quote a request that carried a secret.
    throw new GitHubUnavailableError('GitHub could not be reached.');
  }
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    // A proxy's error page is not an answer from GitHub.
    throw new GitHubUnavailableError(`GitHub sent an unreadable reply (${response.status}).`);
  }
  return { status: response.status, body };
}

function parseUser(value: unknown): GitHubUser | null {
  return isRecord(value) && typeof value.id === 'number' && typeof value.login === 'string'
    ? { id: value.id, login: value.login }
    : null;
}

function parseInstallation(value: unknown): GitHubInstallation | null {
  if (!isRecord(value) || typeof value.id !== 'number' || !isRecord(value.account)) return null;
  const account = parseUser(value.account);
  if (!account || typeof value.account.type !== 'string' || !isRecord(value.permissions))
    return null;
  return {
    id: value.id,
    account: { ...account, type: value.account.type },
    permissions: Object.fromEntries(
      Object.entries(value.permissions).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ),
    suspended: value.suspended_at !== null && value.suspended_at !== undefined,
  };
}

/** A ten-minute App token. GitHub allows a minute of clock difference. */
export function gitHubAppJwt(appId: number, privateKey: string, now = Date.now()): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const seconds = Math.floor(now / 1000);
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iat: seconds - 60,
    exp: seconds + 540,
    iss: String(appId),
  })}`;
  return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(privateKey, 'base64url')}`;
}

export interface GitHubAppRegistration {
  id: number;
  slug: string;
  clientId: string;
  secrets: GitHubAppSecrets;
}

/** Trades the one-use code of GitHub's App manifest page for the new App's keys. */
export async function convertGitHubAppManifest(
  code: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<GitHubAppRegistration> {
  const { status, body } = await send(
    `${gitHubOrigins(env).api}/app-manifests/${encodeURIComponent(code)}/conversions`,
    { method: 'POST' },
  );
  if (
    status !== 201 ||
    !isRecord(body) ||
    typeof body.id !== 'number' ||
    typeof body.slug !== 'string' ||
    typeof body.client_id !== 'string' ||
    typeof body.client_secret !== 'string' ||
    typeof body.pem !== 'string'
  )
    throw new Error(`GitHub did not register the App (${status}). Run the command again.`);
  return {
    id: body.id,
    slug: body.slug,
    clientId: body.client_id,
    secrets: {
      privateKey: body.pem,
      clientSecret: body.client_secret,
      // GitHub sends none for an App registered without a webhook address.
      webhookSecret:
        typeof body.webhook_secret === 'string'
          ? body.webhook_secret
          : randomBytes(32).toString('hex'),
    },
  };
}

/** Reads the App's own record, which also proves that the id and the private key belong together. */
export async function readGitHubApp(
  appId: number,
  privateKey: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ id: number; slug: string; clientId: string }> {
  const { status, body } = await send(`${gitHubOrigins(env).api}/app`, {
    authorization: `Bearer ${gitHubAppJwt(appId, privateKey)}`,
  });
  if (
    status !== 200 ||
    !isRecord(body) ||
    body.id !== appId ||
    typeof body.slug !== 'string' ||
    typeof body.client_id !== 'string'
  )
    throw new Error(`GitHub refused this App id and private key (${status}).`);
  return { id: appId, slug: body.slug, clientId: body.client_id };
}

/** The App's installation on an organization, or null while nobody has installed it. */
export async function findGitHubInstallation(
  appId: number,
  privateKey: string,
  organization: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<GitHubInstallation | null> {
  const { status, body } = await send(
    `${gitHubOrigins(env).api}/orgs/${encodeURIComponent(organization)}/installation`,
    { authorization: `Bearer ${gitHubAppJwt(appId, privateKey)}` },
  );
  if (status === 404) return null;
  const installation = status === 200 ? parseInstallation(body) : null;
  if (!installation) throw new GitHubUnavailableError(`GitHub answered ${status}.`);
  return installation;
}

/** Calls GitHub as the App bound to this gateway. */
export class GitHubAppApi {
  private installation?: { value: GitHubInstallation; readAt: number };
  /** One token per permission, so an App without one of them keeps the other. */
  private readonly tokens = new Map<InstallationPermission, { value: string; expiresAt: number }>();

  constructor(
    private readonly organization: GitHubOrganizationBinding,
    private readonly readSecret: (name: keyof GitHubAppSecrets) => string,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly now = Date.now,
  ) {}

  authorizeUrl(params: { state: string; challenge: string; redirectUri: string }): string {
    const url = new URL('/login/oauth/authorize', gitHubOrigins(this.env).web);
    url.search = new URLSearchParams({
      client_id: this.organization.app.clientId,
      redirect_uri: params.redirectUri,
      state: params.state,
      code_challenge: params.challenge,
      code_challenge_method: 'S256',
      allow_signup: 'false',
      prompt: 'select_account',
    }).toString();
    return url.toString();
  }

  /**
   * Who approved the sign-in. The user token is revoked before this returns, on every path, and a
   * failed revocation fails the sign-in: no live token outlives the callback.
   */
  async identifyUser(params: {
    code: string;
    verifier: string;
    redirectUri: string;
  }): Promise<GitHubUser> {
    const { api, web } = gitHubOrigins(this.env);
    const clientId = this.organization.app.clientId;
    const clientSecret = this.readSecret('clientSecret');
    const exchanged = await send(`${web}/login/oauth/access_token`, {
      method: 'POST',
      body: {
        client_id: clientId,
        client_secret: clientSecret,
        code: params.code,
        redirect_uri: params.redirectUri,
        code_verifier: params.verifier,
      },
    });
    const token =
      exchanged.status === 200 && isRecord(exchanged.body)
        ? exchanged.body.access_token
        : undefined;
    if (typeof token !== 'string' || !token)
      throw new GitHubUnavailableError('GitHub refused the sign-in code.');
    const [identified] = await Promise.allSettled([
      send(`${api}/user`, { authorization: `Bearer ${token}` }),
    ]);
    const revoked = await send(`${api}/applications/${encodeURIComponent(clientId)}/token`, {
      method: 'DELETE',
      authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
      body: { access_token: token },
    });
    // 404: GitHub no longer knows the token.
    if (revoked.status !== 204 && revoked.status !== 404)
      throw new GitHubUnavailableError(`GitHub did not revoke the token (${revoked.status}).`);
    if (identified.status === 'rejected') throw identified.reason;
    const user = identified.value.status === 200 ? parseUser(identified.value.body) : null;
    if (!user) throw new GitHubUnavailableError('GitHub did not say who signed in.');
    return user;
  }

  async checkMembership(userId: number): Promise<MembershipAnswer> {
    try {
      return await this.readMembership(userId);
    } catch (error) {
      if (!hasCode(error, 'GITHUB_UNAVAILABLE') && !hasCode(error, 'GITHUB_APP_SECRET_INVALID'))
        throw error;
      // An outage or a lost key is not an answer: the last confirmed check keeps counting down.
      return unknown(error instanceof Error ? error.message : 'GitHub could not be reached.');
    }
  }

  private async readMembership(userId: number): Promise<MembershipAnswer> {
    const organization = await this.boundInstallation(false);
    if (typeof organization === 'string') return unknown(organization);
    const login = await this.currentLogin(userId);
    if (!login) return unknown('GitHub did not return this account.');
    const { status, body } = await this.asInstallation(
      `/orgs/${encodeURIComponent(organization.account.login)}/memberships/${encodeURIComponent(login)}`,
    );
    if (status === 200) {
      if (
        !isRecord(body) ||
        parseUser(body.organization)?.id !== this.organization.id ||
        parseUser(body.user)?.id !== userId
      )
        return unknown('GitHub answered about another account or organization.');
      if (body.state === 'active')
        return {
          state: 'member',
          login,
          eligible: await this.inMemberTeam(organization.account.login, login),
        };
      return body.state === 'pending'
        ? { state: 'not-member' }
        : unknown('GitHub sent an unknown membership state.');
    }
    if (status !== 404) return unknown(`GitHub answered ${status}.`);
    // GitHub also answers 404 for an App that lost its installation or permission, and for a login
    // that was renamed. It means "not a member" only while all three still hold.
    const [current, sameLogin] = await Promise.all([
      this.boundInstallation(true),
      this.currentLogin(userId),
    ]);
    if (typeof current === 'string') return unknown(current);
    return current.account.login === organization.account.login && sameLogin === login
      ? { state: 'not-member' }
      : unknown('The account or organization was renamed during the check.');
  }

  /** Undefined when GitHub did not answer about every team it was asked for. */
  private async inMemberTeam(organization: string, login: string): Promise<boolean | undefined> {
    const teams = this.organization.memberTeams;
    if (!teams) return true;
    let answered = true;
    for (const team of teams) {
      const { status, body } = await this.asInstallation(
        `/orgs/${encodeURIComponent(organization)}/teams/${encodeURIComponent(team)}/memberships/${encodeURIComponent(login)}`,
      );
      if (status === 200 && isRecord(body) && body.state === 'active') return true;
      // 404: not in this team. A pending invitation is not a membership yet.
      answered &&= status === 200 || status === 404;
    }
    return answered ? false : undefined;
  }

  /** A repository's number, or undefined without a clear answer. A redirect means it was renamed. */
  async repositoryId(repo: string): Promise<number | undefined> {
    const { status, body } = await this.asInstallation(repositoryPath(repo), 'metadata');
    return status === 200 && isRecord(body) && typeof body.id === 'number' ? body.id : undefined;
  }

  /** Whether an account may read a repository, or undefined without a clear answer about both. */
  async canReadRepository(repo: string, user: GitHubUser): Promise<boolean | undefined> {
    const { status, body } = await this.asInstallation(
      `${repositoryPath(repo)}/collaborators/${encodeURIComponent(user.login)}/permission`,
      'metadata',
    );
    if (status === 404) return false;
    if (status !== 200 || !isRecord(body) || parseUser(body.user)?.id !== user.id) return undefined;
    return ['admin', 'write', 'read'].some((permission) => permission === body.permission);
  }

  /** The bound organization's installation, or why it cannot answer about members. */
  private async boundInstallation(fresh: boolean): Promise<GitHubInstallation | string> {
    const cached = this.installation;
    if (!fresh && cached && this.now() - cached.readAt < INSTALLATION_CACHE_MS) return cached.value;
    this.installation = undefined;
    const { status, body } = await send(
      `${gitHubOrigins(this.env).api}/app/installations/${this.organization.app.installationId}`,
      { authorization: this.appAuthorization() },
    );
    if (status !== 200) return `The GitHub App is not installed (${status}).`;
    const value = parseInstallation(body);
    if (!value || value.account.id !== this.organization.id)
      return 'The GitHub App is installed on another account.';
    if (value.suspended) return 'The GitHub App installation is suspended.';
    if (!value.permissions.members) return 'The GitHub App lost its Members permission.';
    this.installation = { value, readAt: this.now() };
    return value;
  }

  /** The login an account has now: a stored one may have been handed to somebody else. */
  async currentLogin(userId: number): Promise<string | null> {
    const { status, body } = await this.asInstallation(`/user/${userId}`);
    const user = status === 200 ? parseUser(body) : null;
    return user?.id === userId ? user.login : null;
  }

  private appAuthorization(): string {
    return `Bearer ${gitHubAppJwt(this.organization.app.id, this.readSecret('privateKey'), this.now())}`;
  }

  private async asInstallation(
    path: string,
    permission: InstallationPermission = 'members',
  ): Promise<GitHubReply> {
    const reply = await send(`${gitHubOrigins(this.env).api}${path}`, {
      authorization: `Bearer ${await this.installationToken(permission)}`,
    });
    if (reply.status === 401) this.tokens.delete(permission);
    return reply;
  }

  private async installationToken(permission: InstallationPermission): Promise<string> {
    const held = this.tokens.get(permission);
    if (held && this.now() < held.expiresAt - TOKEN_MARGIN_MS) return held.value;
    this.tokens.delete(permission);
    const { status, body } = await send(
      `${gitHubOrigins(this.env).api}/app/installations/${this.organization.app.installationId}/access_tokens`,
      {
        method: 'POST',
        authorization: this.appAuthorization(),
        body: { permissions: { [permission]: 'read' } },
      },
    );
    if (
      status !== 201 ||
      !isRecord(body) ||
      typeof body.token !== 'string' ||
      typeof body.expires_at !== 'string'
    )
      throw new GitHubUnavailableError(`GitHub issued no installation token (${status}).`);
    this.tokens.set(permission, { value: body.token, expiresAt: Date.parse(body.expires_at) });
    return body.token;
  }
}

const repositoryPath = (repo: string) =>
  `/repos/${repo.split('/').map(encodeURIComponent).join('/')}`;

function unknown(reason: string): MembershipAnswer {
  return { state: 'unknown', reason };
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}
