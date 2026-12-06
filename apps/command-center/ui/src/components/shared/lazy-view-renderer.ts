import { html, type TemplateResult } from 'lit';

import { reloadWindow } from '../../utils/app-shell-routing.js';
import type { LazyViewRegistry } from '../../utils/lazy-views.js';

export interface LazyViewUpdateHost {
  requestUpdate(): void;
}

const pendingHostUpdates = new WeakMap<LazyViewUpdateHost, Set<string>>();

function scheduleHostUpdateOnSettle(
  host: LazyViewUpdateHost,
  key: string,
  pending: Promise<boolean>,
): void {
  let keys = pendingHostUpdates.get(host);
  if (!keys) {
    keys = new Set<string>();
    pendingHostUpdates.set(host, keys);
  }
  if (keys.has(key)) return;
  keys.add(key);
  void pending.finally(() => {
    keys.delete(key);
    host.requestUpdate();
  });
}

export function renderLazyView<K extends string>(
  registry: LazyViewRegistry<K>,
  key: K,
  renderLoaded: () => TemplateResult,
  host?: LazyViewUpdateHost,
): TemplateResult {
  const state = registry.getState(key);
  if (state.status === 'loaded') return renderLoaded();
  if (state.status === 'idle' || (state.status === 'loading' && host)) {
    const loading = registry.load(key);
    if (host) scheduleHostUpdateOnSettle(host, key, loading);
  }
  if (state.status === 'error') {
    return html`
      <div
        class="fa-lazy-error"
        role="alert"
        data-lazy-view-error=${key}
        style="display:flex;flex-wrap:wrap;align-items:center;gap:12px;padding:16px;font-family:var(--font-mono,monospace);font-size:12px;color:var(--color-status-fail,#f87171);"
      >
        <span
          >Failed to load ${registry.getLabel(key)}: ${state.error}. If Command Center was recently
          updated, reload to fetch the latest bundle.</span
        >
        <button
          type="button"
          data-lazy-view-retry=${key}
          style="padding:4px 10px;border:1px solid currentColor;border-radius:4px;background:transparent;color:inherit;font:inherit;cursor:pointer;"
          @click=${() => {
            const retrying = registry.retry(key);
            if (host) scheduleHostUpdateOnSettle(host, key, retrying);
          }}
        >
          Retry
        </button>
        <button
          type="button"
          data-lazy-view-reload=${key}
          style="padding:4px 10px;border:1px solid currentColor;border-radius:4px;background:transparent;color:inherit;font:inherit;cursor:pointer;"
          @click=${() => reloadWindow()}
        >
          Reload
        </button>
      </div>
    `;
  }
  return html`<hydrating-placeholder
    label=${`Loading ${registry.getLabel(key)}`}
  ></hydrating-placeholder>`;
}
