import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkViewLinkContract } from './check-view-link-contract.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function createFixtureRepo(t, files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'view-link-contract-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const baseFiles = {
    'packages/protocol/src/surfaces/view-links-schema.ts': `
export const CANONICAL_VIEW_ROUTES = new Set(['fleet', 'plan', 'drops']);
export const PRIVATE_VIEW_QUERY_PARAMETERS = new Set(['connect', 'token', 'password', 'code', 'draft', 'draftMode', 'replay', 'sharedView']);
export const ARTIFACT_BROWSER_PARAMS = ['artifactFile'] as const;
export const VIEW_QUERY_PARAMETERS = new Set(['tab', 'run', ...ARTIFACT_BROWSER_PARAMS]);
`,
    'packages/protocol/src/surfaces/view-state.ts': `
export const VIEW_STATE_PARAMETERS = new Set(['panels', 'nativeMarkdownView']);
`,
    'apps/command-center/ui/src/utils/app-shell-routing.ts': `
export const VALID_SHELL_ROUTES = new Set(['onboarding', 'fleet', 'plan', 'drops']);
`,
    'apps/command-center/ui/src/utils/url-state.ts': `
export function navigateHash(next: string) {
  location.hash = next;
  history.replaceState(null, '', next);
}
`,
    'apps/companion/src/screen.ts': `
import { viewChoiceField } from '@farmslot/protocol';
export const mdField = viewChoiceField('nativeMarkdownView', 'rendered', ['rendered', 'raw']);
`,
    ...files,
  };
  for (const [rel, content] of Object.entries(baseFiles)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return root;
}

test('real repository passes the cross-app view-link contract check', async () => {
  const result = await checkViewLinkContract(REPO_ROOT);
  assert.deepEqual(result.errors, []);
  assert.ok(result.checkedRoutes.includes('plan'));
  assert.ok(result.checkedRoutes.includes('drops'));
  for (const key of [
    'session',
    'nativeMarkdownView',
    'slowest',
    'reviewSequence',
    'reviewSequenceContext',
    'slotChatMode',
  ]) {
    assert.ok(result.discoveredParams.includes(key), `expected ${key} to be discovered`);
  }
});

test('missing VALID_SHELL_ROUTES entry fails closed', async (t) => {
  const root = createFixtureRepo(t, {
    'apps/command-center/ui/src/utils/app-shell-routing.ts': `
export const VALID_SHELL_ROUTES = new Set(['onboarding', 'fleet', 'plan', 'drops', 'unregistered-view']);
`,
  });
  const result = await checkViewLinkContract(root);
  assert.ok(
    result.errors.some((e) => e.includes('#unregistered-view')),
    `expected missing route error, got: ${JSON.stringify(result.errors)}`,
  );
});

test('unregistered view*Field and ViewChoiceContext keys fail in both CC UI and Companion', async (t) => {
  const root = createFixtureRepo(t, {
    'apps/command-center/ui/src/components/sample.ts': `
export const f1 = viewChoiceField('ccDriftParam', 'a', ['a', 'b']);
export const f2 = viewScopedIntegerField('panels', 'scopedDrift', 'x', 0);
export const ctx = { route: 'fleet', param: 'ctxDriftParam', defaultValue: 'closed' };
`,
    'apps/companion/src/features/sample.ts': `
export const f3 = viewToggleField('companionDriftParam', 'id', false);
`,
  });
  const result = await checkViewLinkContract(root);
  for (const key of ['ccDriftParam', 'scopedDrift', 'ctxDriftParam', 'companionDriftParam']) {
    assert.ok(
      result.errors.some((e) => e.includes(`"${key}"`)),
      `expected unregistered param error for ${key}, got: ${JSON.stringify(result.errors)}`,
    );
  }
});

test('hash URLSearchParams writes and hash literals are validated while /api/ URLs are ignored', async (t) => {
  const root = createFixtureRepo(t, {
    'apps/command-center/ui/src/components/hash-writer.ts': `
export function updateHash(hash: string) {
  const raw = hash.replace('#', '');
  const params = new URLSearchParams(raw);
  params.set('unregisteredHashParam', '1');
  return \`#plan?\${params.toString()}\`;
}
export function buildApiUrl() {
  const params = new URLSearchParams();
  params.set('v', 'sha123');
  return \`/api/artifact?\${params.toString()}\`;
}
export const directLink = '#plan?literalDrift=1&connect=ok';
`,
  });
  const result = await checkViewLinkContract(root);
  assert.ok(result.errors.some((e) => e.includes('"unregisteredHashParam"')));
  assert.ok(result.errors.some((e) => e.includes('"literalDrift"')));
  assert.ok(!result.errors.some((e) => e.includes('"v"')));
  assert.ok(!result.errors.some((e) => e.includes('"connect"')));
});

test('raw location.hash and history mutations outside approved modules fail closed', async (t) => {
  const root = createFixtureRepo(t, {
    'apps/command-center/ui/src/components/bad-nav.ts': `
export function jump() {
  window.location.hash = '#plan';
  history.pushState(null, '', '#drops');
}
`,
    'apps/companion/src/bad-history.ts': `
export function replace() {
  window.history.replaceState(null, '', '#fleet');
}
`,
  });
  const result = await checkViewLinkContract(root);
  assert.equal(
    result.errors.filter((e) => e.includes('Unauthorized raw navigation mutation')).length,
    3,
    JSON.stringify(result.errors),
  );
});

test('strictly unshareable private params cannot be added to VIEW_QUERY_PARAMETERS', async (t) => {
  const root = createFixtureRepo(t, {
    'packages/protocol/src/surfaces/view-links-schema.ts': `
export const CANONICAL_VIEW_ROUTES = new Set(['fleet', 'plan', 'drops']);
export const PRIVATE_VIEW_QUERY_PARAMETERS = new Set(['connect', 'token', 'password', 'code', 'draft', 'draftMode', 'replay', 'sharedView']);
export const ARTIFACT_BROWSER_PARAMS = ['artifactFile'] as const;
export const VIEW_QUERY_PARAMETERS = new Set(['tab', 'token']);
`,
  });
  const result = await checkViewLinkContract(root);
  assert.ok(result.errors.some((e) => e.includes('Private/unshareable parameter "token"')));
});
