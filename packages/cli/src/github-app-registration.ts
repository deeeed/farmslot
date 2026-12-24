// GitHub's App manifest flow: a local page posts the App's description to GitHub, where an
// organization owner confirms it, and GitHub hands back a one-use code for the App's keys.
import { randomBytes } from 'node:crypto';

import {
  convertGitHubAppManifest,
  type GitHubAppRegistration,
  gitHubOrigins,
} from '@farmslot/credential-store';
import { GITHUB_APP_WEBHOOK_PATH, GITHUB_CALLBACK_PATH } from '@farmslot/protocol';

import { openLoopbackPage } from './loopback-page.js';

const WAIT_MS = 30 * 60_000;
const CREATED_PATH = '/created';

/** Only what identity needs: no write permission, and one subscribed event. */
export function gitHubAppManifest(organization: string, publicOrigin: string, returnUrl: string) {
  return {
    // App names are unique across GitHub and at most 34 characters.
    name: `farmslot-${organization}`.slice(0, 27) + `-${randomBytes(3).toString('hex')}`,
    url: publicOrigin,
    redirect_url: returnUrl,
    callback_urls: [`${publicOrigin}${GITHUB_CALLBACK_PATH}`],
    hook_attributes: {
      url: `${publicOrigin}${GITHUB_APP_WEBHOOK_PATH}`,
      active: publicOrigin.startsWith('https:'),
    },
    public: false,
    default_permissions: { members: 'read', metadata: 'read', pull_requests: 'read' },
    default_events: ['organization'],
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`);
}

export function gitHubAppInstallUrl(organization: string, slug: string): string {
  const { web } = gitHubOrigins();
  return `${web}/organizations/${encodeURIComponent(organization)}/settings/apps/${encodeURIComponent(slug)}/installations`;
}

export async function registerGitHubApp(options: {
  organization: string;
  publicOrigin: string;
  open: (url: string) => void;
}): Promise<GitHubAppRegistration> {
  const { organization, publicOrigin } = options;
  const state = randomBytes(24).toString('base64url');
  const action = `${gitHubOrigins().web}/organizations/${encodeURIComponent(organization)}/settings/apps/new?state=${state}`;
  const page = await openLoopbackPage({
    path: CREATED_PATH,
    timeoutMs: WAIT_MS,
    accept: (query) => query.get('state') === state && Boolean(query.get('code')),
    done: 'The App exists. Go back to the terminal.',
    start: (origin) => {
      const manifest = JSON.stringify(
        gitHubAppManifest(organization, publicOrigin, `${origin}${CREATED_PATH}`),
      );
      return (
        `<form method="post" action="${escapeHtml(action)}">` +
        `<input type="hidden" name="manifest" value="${escapeHtml(manifest)}">` +
        `<button>Create the GitHub App for ${escapeHtml(organization)}</button></form>` +
        '<script>document.forms[0].submit()</script>'
      );
    },
  });
  try {
    options.open(`${page.origin}/`);
    const code = (await page.result).get('code') ?? '';
    return await convertGitHubAppManifest(code);
  } finally {
    page.close();
  }
}
