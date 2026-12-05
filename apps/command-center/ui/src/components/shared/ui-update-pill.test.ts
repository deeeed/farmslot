import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { nothing } from 'lit';

import { litBinding, litText } from '../../testing/lit-text.js';

import { renderUiUpdatePill, shouldShowUiUpdatePill, UiUpdatePill } from './ui-update-pill.js';

test('shouldShowUiUpdatePill hides when empty or dismissed for the same asset, and re-shows for newer builds', () => {
  assert.equal(shouldShowUiUpdatePill(null, null), false);
  assert.equal(shouldShowUiUpdatePill('   ', null), false);
  assert.equal(shouldShowUiUpdatePill('/assets/index-AAA.js', null), true);
  assert.equal(shouldShowUiUpdatePill('/assets/index-AAA.js', '/assets/index-AAA.js'), false);
  assert.equal(shouldShowUiUpdatePill('/assets/index-BBB.js', '/assets/index-AAA.js'), true);
});

test('renderUiUpdatePill renders high-contrast reload pill with data-testid and invokes reload/dismiss handlers', () => {
  assert.equal(
    renderUiUpdatePill({
      nextAsset: null,
      dismissedAsset: null,
      onReload: () => undefined,
      onDismiss: () => undefined,
    }),
    nothing,
  );

  let reloadCalls = 0;
  let dismissCalls = 0;
  const rendered = renderUiUpdatePill({
    nextAsset: '/assets/index-NEWHASH.js',
    dismissedAsset: null,
    onReload: () => {
      reloadCalls += 1;
    },
    onDismiss: () => {
      dismissCalls += 1;
    },
  });

  if (rendered === nothing) {
    assert.fail('Expected renderUiUpdatePill to return a TemplateResult');
  }
  const text = litText(rendered);
  assert.match(text, /New UI build ready/);
  assert.match(text, /Reload/);
  assert.match(text, /×/);

  const templateStrings = rendered.strings.join('');
  assert.match(templateStrings, /data-testid="cc-ui-update-banner"/);
  assert.match(templateStrings, /data-testid="cc-ui-update-reload"/);
  assert.match(templateStrings, /data-testid="cc-ui-update-dismiss"/);

  const onReload = litBinding(rendered, /data-testid="cc-ui-update-reload"[\s\S]*?@click=$/);
  const onDismiss = litBinding(rendered, /data-testid="cc-ui-update-dismiss"[\s\S]*?@click=$/);
  assert.equal(typeof onReload, 'function');
  assert.equal(typeof onDismiss, 'function');
  if (typeof onReload === 'function') onReload();
  if (typeof onDismiss === 'function') onDismiss();
  assert.equal(reloadCalls, 1);
  assert.equal(dismissCalls, 1);
});

test('UiUpdatePill never uses position: fixed and mounts inside fleet-summary-bar in app-shell', () => {
  const css = [UiUpdatePill.styles]
    .flat()
    .map((style) => String(style))
    .join('\n');
  assert.doesNotMatch(css, /position:\s*fixed/);

  const appShell = readFileSync(new URL('../app-shell.ts', import.meta.url), 'utf8');
  assert.match(
    appShell,
    /<fleet-summary-bar[\s\S]*?<ui-update-pill[\s\S]*?slot="ui-update"[\s\S]*?<\/fleet-summary-bar>/,
    'UI update reload pill must mount inside the fixed-height fleet-summary-bar top bar',
  );
});
