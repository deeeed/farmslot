import assert from 'node:assert/strict';
import test from 'node:test';

import { html, nothing } from 'lit';

import { litBinding, litBindings, litText } from '../../testing/lit-text.js';
import { createLazyViewRegistry } from '../../utils/lazy-views.js';

import { renderLazyOverlay, renderLazyView } from './lazy-view-renderer.js';

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('renderLazyView shows hydrating placeholder while loading and updates host once on settle', async () => {
  const deferred = createDeferred();
  let loads = 0;
  const registry = createLazyViewRegistry({
    panel: {
      label: 'Test Panel',
      load: () => {
        loads += 1;
        return deferred.promise;
      },
    },
  });

  let hostUpdates = 0;
  const host = {
    requestUpdate: () => {
      hostUpdates += 1;
    },
  };

  const loadingA = renderLazyView(registry, 'panel', () => html`<div class="ready">OK</div>`, host);
  const loadingB = renderLazyView(registry, 'panel', () => html`<div class="ready">OK</div>`, host);
  assert.equal(loads, 1);
  assert.match(litText(loadingA), /Loading Test Panel/);
  assert.match(litText(loadingB), /Loading Test Panel/);

  deferred.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(hostUpdates, 1, 'deduplicates host updates for repeated renders during one load');

  const loaded = renderLazyView(registry, 'panel', () => html`<div class="ready">OK</div>`, host);
  assert.match(litText(loaded), /OK/);
});

test('renderLazyOverlay returns nothing while loading, surfaces dismissible error on failure, and recovers on retry', async () => {
  let attempt = 0;
  let pending = createDeferred();
  const registry = createLazyViewRegistry({
    modal: {
      label: 'Slot Actions',
      load: () => {
        attempt += 1;
        return pending.promise;
      },
    },
  });

  let hostUpdates = 0;
  const host = {
    requestUpdate: () => {
      hostUpdates += 1;
    },
  };

  const whileLoading = renderLazyOverlay(
    registry,
    'modal',
    () => html`<slot-actions-modal></slot-actions-modal>`,
    { host, onClose: () => undefined },
  );
  assert.equal(whileLoading, nothing, 'avoids loading flash for fast local chunks');
  assert.equal(attempt, 1);

  pending.reject(new Error('ChunkLoadError: missing hash'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(hostUpdates, 1);

  const errorTemplate = renderLazyOverlay(
    registry,
    'modal',
    () => html`<slot-actions-modal></slot-actions-modal>`,
    { host, onClose: () => undefined },
  );
  assert.notEqual(errorTemplate, nothing);
  const errorText = litText(errorTemplate);
  assert.match(errorText, /Slot Actions/);
  assert.match(errorText, /ChunkLoadError: missing hash/);
  assert.match(errorText, /Retry/);
  assert.match(errorText, /Reload/);
  assert.match(errorText, /Close/);

  pending = createDeferred();
  const retryPromise = registry.retry('modal');
  pending.resolve();
  assert.equal(await retryPromise, true);
  assert.equal(attempt, 2);

  const loadedTemplate = renderLazyOverlay(
    registry,
    'modal',
    () => html`<div data-testid="modal-ready">Ready Modal</div>`,
    { host, onClose: () => undefined },
  );
  assert.match(litText(loadedTemplate), /Ready Modal/);
});

test('renderLazyOverlay fires onRetrySuccess only after retry succeeds and closes on Escape', async () => {
  let attempt = 0;
  let pending = createDeferred();
  const registry = createLazyViewRegistry({
    modal: {
      label: 'Gateway Connection',
      load: () => {
        attempt += 1;
        return pending.promise;
      },
    },
  });

  let closed = 0;
  let retrySuccesses = 0;
  const host = { requestUpdate: () => undefined };

  renderLazyOverlay(registry, 'modal', () => html`<div>Loaded</div>`, {
    host,
    onClose: () => {
      closed += 1;
    },
    onRetrySuccess: () => {
      retrySuccesses += 1;
    },
  });

  pending.reject(new Error('first failure'));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const errorTemplate = renderLazyOverlay(registry, 'modal', () => html`<div>Loaded</div>`, {
    host,
    onClose: () => {
      closed += 1;
    },
    onRetrySuccess: () => {
      retrySuccesses += 1;
    },
  });

  const keydown = litBinding(errorTemplate, '@keydown=');
  assert.equal(typeof keydown, 'function');
  let stopped = 0;
  (keydown as (event: { key: string; stopPropagation: () => void }) => void)({
    key: 'Enter',
    stopPropagation: () => {
      stopped += 1;
    },
  });
  assert.equal(closed, 0);
  assert.equal(stopped, 0);

  (keydown as (event: { key: string; stopPropagation: () => void }) => void)({
    key: 'Escape',
    stopPropagation: () => {
      stopped += 1;
    },
  });
  assert.equal(closed, 1);
  assert.equal(stopped, 1);

  const clickHandlers = litBindings(errorTemplate, '@click=');
  // Backdrop click, dialog stopPropagation, close button, Retry button, Reload button
  const retryClick = clickHandlers[3];
  assert.equal(typeof retryClick, 'function');

  // Second attempt fails -> onRetrySuccess must NOT fire.
  pending = createDeferred();
  (retryClick as () => void)();
  pending.reject(new Error('second failure'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attempt, 2);
  assert.equal(retrySuccesses, 0);

  // Third attempt succeeds -> onRetrySuccess fires once.
  const secondErrorTemplate = renderLazyOverlay(registry, 'modal', () => html`<div>Loaded</div>`, {
    host,
    onClose: () => {
      closed += 1;
    },
    onRetrySuccess: () => {
      retrySuccesses += 1;
    },
  });
  const secondRetryClick = litBindings(secondErrorTemplate, '@click=')[3];
  assert.equal(typeof secondRetryClick, 'function');
  pending = createDeferred();
  (secondRetryClick as () => void)();
  pending.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attempt, 3);
  assert.equal(retrySuccesses, 1);
});
