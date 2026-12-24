import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';

// The cache status row stays in flow and the global transfer indicator lives in the fixed-height
// top bar with an anchored popover (position: absolute, never position: fixed) so bottom views,
// including the Co-Pilot composer and its approval controls, are never covered or shifted.
mock.module('@farmslot/local-store/browser', {
  namedExports: {
    browserResourceStoreDiagnostics: () => ({}),
    createBrowserSqliteResourceStore: async () => ({}),
  },
});
mock.module('../resource-cache.js', {
  namedExports: {
    getResourceCache: () => undefined,
    getResourceStoreMetadata: () => undefined,
    getResourceStoreNotice: () => '',
    getResourceWorkspaceAccess: () => 'farm',
    getResourceWorkspaceKey: () => '',
    subscribeResourceCache: () => () => undefined,
  },
});
mock.module('../gateway-client.js', { namedExports: { gateway: {} } });

const { ResourceStoreNotice } = await import('./resource-store-notice.js');
const { FileTransferProgressBanner } = await import('./shared/file-transfer-progress-banner.js');

test('bottom status row and transfer indicator never use fixed overlays or shift bottom chrome', () => {
  for (const component of [ResourceStoreNotice, FileTransferProgressBanner]) {
    const css = [component.styles]
      .flat()
      .map((style) => String(style))
      .join('\n');
    assert.doesNotMatch(
      css,
      /position:\s*fixed/,
      `${component.name} must never use position: fixed overlays`,
    );
  }
  const transferCss = [FileTransferProgressBanner.styles]
    .flat()
    .map((style) => String(style))
    .join('\n');
  assert.match(
    transferCss,
    /\.ftp-popover\s*\{[^}]*position:\s*absolute/s,
    'header transfer popover must anchor with position: absolute below the top-bar pill',
  );
  const appShell = readFileSync(new URL('./app-shell.ts', import.meta.url), 'utf8');
  assert.match(
    appShell,
    /<fleet-summary-bar[\s\S]*?<file-transfer-progress-banner[\s\S]*?slot="transfers"[\s\S]*?<\/fleet-summary-bar>/,
    'global file-transfer indicator must mount inside the fixed-height fleet-summary-bar top bar',
  );
  assert.doesNotMatch(
    appShell,
    /renderMainContent\(\)\}\s*<file-transfer-progress-banner/,
    'file-transfer indicator must not mount in-flow below main content where it shifts viewport height',
  );
  const index = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  const rule = (selector: string) =>
    [...index.matchAll(new RegExp(`(?:^|\\n)\\s*${selector} \\{([^}]*)\\}`, 'g'))]
      .map((match) => match[1])
      .join(';');
  for (const declaration of [/display:\s*flex/, /flex-direction:\s*column/])
    assert.match(rule('body'), declaration);
  for (const declaration of [/flex:\s*1 1 0/, /min-height:\s*0/])
    assert.match(rule('farm-app'), declaration);
});
