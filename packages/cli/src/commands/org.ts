// `farmslot org init`: binds this gateway to one GitHub organization through its own GitHub App
// (ADR-084). It runs on the gateway host while every gateway on this home is stopped.
import { readFileSync } from 'node:fs';

import type { Command } from 'commander';

import {
  assertBreakGlassAdmin,
  type CredentialStore,
  CredentialStoreRuntime,
  findGitHubInstallation,
  type GitHubAppSecrets,
  GitHubIdentityWriter,
  type GitHubInstallation,
  type GitHubOrganizationBinding,
  isGitHubTeamSlug,
  preparedGitHubAppKeySet,
  readCredentialStoreOffline,
  readGitHubApp,
  readGitHubAppSecret,
  writeGitHubAppSecrets,
} from '@farmslot/credential-store';
import { GITHUB_APP_WEBHOOK_PATH, GITHUB_CALLBACK_PATH } from '@farmslot/protocol';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';

import { dim, green } from '../colors.js';
import { gatewayNativeOwnerConfigured } from '../gateway-native-owner.js';
import { gitHubAppInstallUrl, registerGitHubApp } from '../github-app-registration.js';
import { openUrl } from '../open-url.js';
import { OutputContext } from '../output.js';

const INSTALL_WAIT_MS = 15 * 60_000;
const INSTALL_POLL_MS = 3_000;

interface OrgInitOptions {
  publicUrl?: string;
  returnTarget: string[];
  memberTeam: string[];
  appId?: string;
  privateKeyFile?: string;
  clientSecretFile?: string;
  webhookSecretFile?: string;
  browser?: boolean;
}

const collect = (value: string, previous: string[]) => [...previous, value];

/** The origin GitHub sends browsers back to. Codes travel through it, so it must be encrypted. */
export function parsePublicOrigin(value: string): string {
  const url = new URL(value.replace(/^ws(s?):/u, 'http$1:'));
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname)))
    throw new Error(`The public address must use https: ${value}`);
  return url.origin;
}

/** One exact Command Center page, written the way a browser reports its own address. */
export function parseReturnTarget(value: string): string {
  const url = new URL(value);
  if (url.search || url.hash || url.username || url.password)
    throw new Error(`A return target is a plain page address: ${value}`);
  parsePublicOrigin(url.origin);
  return url.toString();
}

/** `everyone` lifts a limit set by an earlier run. */
export function parseMemberTeams(values: string[]): string[] {
  if (values.includes('everyone')) {
    if (values.length > 1) throw new Error('Pass either --member-team everyone or team names.');
    return [];
  }
  return [
    ...new Set(
      values.map((value) => {
        if (!isGitHubTeamSlug(value))
          throw new Error(`Use the team's name as it appears in its GitHub address: ${value}`);
        return value;
      }),
    ),
  ];
}

function refuseWithoutNativeOwner(): void {
  if (gatewayNativeOwnerConfigured()) return;
  throw new Error(
    'Set FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID for this gateway first.\n' +
      'Native sessions here belong to the only admin person. As soon as a second person exists,\n' +
      'the gateway cannot tell whose they are and switches them off.\n' +
      'Next: add FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=<your principal id> to the gateway checkout’s .env\n' +
      '(farmslot principal list shows the id), then run this command again.',
  );
}

function givenSecrets(opts: OrgInitOptions): Partial<GitHubAppSecrets> {
  const read = (file: string | undefined) => (file ? readFileSync(file, 'utf8').trim() : undefined);
  const privateKey = read(opts.privateKeyFile);
  const clientSecret = read(opts.clientSecretFile);
  const webhookSecret = read(opts.webhookSecretFile);
  return {
    ...(privateKey ? { privateKey } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(webhookSecret ? { webhookSecret } : {}),
  };
}

/** Flags win over the files an earlier run stored, so a re-run can replace a single key. */
function resolveSecrets(keySet: string, opts: OrgInitOptions): GitHubAppSecrets {
  const given = givenSecrets(opts);
  return {
    privateKey: given.privateKey ?? readGitHubAppSecret(keySet, 'privateKey'),
    clientSecret: given.clientSecret ?? readGitHubAppSecret(keySet, 'clientSecret'),
    webhookSecret: given.webhookSecret ?? readGitHubAppSecret(keySet, 'webhookSecret'),
  };
}

async function waitForInstallation(
  appId: number,
  privateKey: string,
  organization: string,
  onMissing: () => void,
): Promise<GitHubInstallation> {
  const deadline = Date.now() + INSTALL_WAIT_MS;
  let installation = await findGitHubInstallation(appId, privateKey, organization);
  if (!installation) onMissing();
  while (!installation) {
    if (Date.now() >= deadline)
      throw new Error(
        `The App is not installed on ${organization} yet. After an owner installs it, run: farmslot org init ${organization} --app-id ${appId}`,
      );
    await new Promise((resolve) => setTimeout(resolve, INSTALL_POLL_MS));
    installation = await findGitHubInstallation(appId, privateKey, organization);
  }
  if (installation.account.type !== 'Organization')
    throw new Error(`${installation.account.login} is a personal account, not an organization.`);
  if (installation.suspended) throw new Error('The App installation is suspended on GitHub.');
  if (!installation.permissions.members)
    throw new Error('The App needs the organization permission Members: read.');
  return installation;
}

async function initOrganization(
  organization: string,
  opts: OrgInitOptions,
  store: CredentialStore,
  say: (line: string) => void,
): Promise<GitHubOrganizationBinding> {
  const bound = store.organization;
  const publicUrl = opts.publicUrl ?? bound?.publicOrigin ?? process.env.FARMSLOT_PUBLIC_URL;
  if (!publicUrl)
    throw new Error('Pass --public-url <https address where browsers reach this gateway>.');
  const publicOrigin = parsePublicOrigin(publicUrl);
  const returnTargets = [
    ...new Set([
      `${publicOrigin}/`,
      ...(opts.returnTarget.length
        ? opts.returnTarget.map(parseReturnTarget)
        : (bound?.returnTargets ?? []).filter((target) => target !== `${bound?.publicOrigin}/`)),
    ]),
  ];
  const memberTeams = opts.memberTeam.length
    ? parseMemberTeams(opts.memberTeam)
    : bound?.memberTeams;
  const open = (url: string) => {
    say(`  ${url}`);
    if (opts.browser !== false) openUrl(url);
  };
  let appId = opts.appId === undefined ? bound?.app.id : Number(opts.appId);
  if (appId !== undefined && (!Number.isSafeInteger(appId) || appId <= 0))
    throw new Error('--app-id is the number on the App’s settings page.');
  let secrets: GitHubAppSecrets;
  if (appId === undefined) {
    say(`Create the GitHub App for ${organization} in your browser:`);
    const app = await registerGitHubApp({ organization, publicOrigin, open });
    // Kept at once: GitHub shows these keys only here, and the install may need another person.
    writeGitHubAppSecrets(preparedGitHubAppKeySet(app.id), app.secrets);
    ({ secrets, id: appId } = app);
  } else {
    const keySet = bound?.app.id === appId ? bound.app.keySet : preparedGitHubAppKeySet(appId);
    secrets = resolveSecrets(keySet, opts);
  }
  const app = await readGitHubApp(appId, secrets.privateKey);
  const installation = await waitForInstallation(appId, secrets.privateKey, organization, () => {
    say(`Install the App on ${organization}. An organization owner approves it:`);
    open(gitHubAppInstallUrl(organization, app.slug));
  });
  if (bound && bound.id !== installation.account.id)
    throw new Error(
      `This gateway already serves ${bound.login}. One gateway serves one organization.`,
    );
  return new GitHubIdentityWriter(new CredentialStoreRuntime()).bindOrganizationOffline(
    {
      host: 'github.com',
      id: installation.account.id,
      login: installation.account.login,
      app: { id: app.id, clientId: app.clientId, slug: app.slug, installationId: installation.id },
      publicOrigin,
      returnTargets,
      ...(memberTeams?.length ? { memberTeams } : {}),
    },
    secrets,
  );
}

export function registerOrgCommand(program: Command): void {
  const org = program.command('org').description('GitHub organization sign-in for this gateway');
  org
    .command('init')
    .description('Bind this gateway to one GitHub organization (local-only; gateways stopped)')
    .argument('<organization>', 'GitHub organization login')
    .option('--public-url <url>', 'https address where browsers reach this gateway')
    .option(
      '--return-target <url>',
      'another Command Center page that may finish a sign-in (repeatable)',
      collect,
      [],
    )
    .option(
      '--member-team <team>',
      'only people in this GitHub team become members; "everyone" lifts the limit (repeatable)',
      collect,
      [],
    )
    .option('--app-id <id>', 'use an App you already registered instead of creating one')
    .option('--private-key-file <file>', 'its private key (PEM)')
    .option('--client-secret-file <file>', 'its client secret')
    .option('--webhook-secret-file <file>', 'its webhook secret')
    .option('--no-browser', 'print GitHub addresses instead of opening them')
    .action(async (organization: string, opts: OrgInitOptions, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ json?: boolean; gateway?: string; url?: string }>();
      const output = new OutputContext(globals.json ?? false);
      try {
        if (globals.gateway || globals.url)
          throw new Error(
            '`farmslot org init` changes this host’s store. Run it on the gateway host.',
          );
        // Every refusal comes before anything is created on GitHub.
        refuseWithoutNativeOwner();
        const store = readCredentialStoreOffline();
        if (store.activatedAt === null)
          throw new Error('Set up sign-in on this gateway first: farmslot auth password');
        assertBreakGlassAdmin(store, 'bind this gateway to a GitHub organization');
        const binding = await initOrganization(organization, opts, store, (line) =>
          process.stderr.write(`${line}\n`),
        );
        if (output.json) return output.writeJson({ organization: binding });
        const callback = `${binding.publicOrigin}${GITHUB_CALLBACK_PATH}`;
        output.write(
          `${green('[OK]')} This gateway serves the GitHub organization ${binding.login}.\n` +
            `${dim(`App callback: ${callback}`)}\n` +
            `${dim(`App webhook:  ${binding.publicOrigin}${GITHUB_APP_WEBHOOK_PATH}`)}\n` +
            `Members: ${binding.memberTeams ? `people in ${binding.memberTeams.join(', ')}` : 'everybody in the organization'}, from their first sign-in.\n` +
            'Next: start the gateway, sign in another way, then link your GitHub account from the account menu.\n' +
            'Keep one admin person who never links GitHub, for when GitHub is down.\n',
        );
      } catch (error) {
        output.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    });
}
