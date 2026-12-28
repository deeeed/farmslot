import { html, nothing, type TemplateResult } from 'lit';

import './hydrating-placeholder.js';

import { reloadWindow } from '../../utils/app-shell-routing.js';
import type { LazyViewRegistry } from '../../utils/lazy-views.js';

export interface LazyViewUpdateHost {
  requestUpdate(): void;
}

export type LazyViewLoader<K extends string> = Pick<
  LazyViewRegistry<K>,
  'getState' | 'getLabel' | 'load' | 'retry'
>;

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
  registry: LazyViewLoader<K>,
  key: K,
  renderLoaded: () => TemplateResult,
  host?: LazyViewUpdateHost,
  onRetrySuccess?: () => void,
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
            if (onRetrySuccess) {
              void retrying.then((ok) => {
                if (ok) onRetrySuccess();
              });
            }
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
  return html`<farm-hydrating
    data-skeleton="view"
    style="padding:24px"
    message=${`Loading ${registry.getLabel(key)}`}
  ></farm-hydrating>`;
}

export interface RenderLazyOverlayOptions {
  host?: LazyViewUpdateHost;
  onClose?: () => void;
  onRetrySuccess?: () => void;
  closeLabel?: string;
}

/**
 * Renders an on-demand modal/overlay once its lazy module is loaded.
 * While loading, returns `nothing` so fast local chunks open with zero flash;
 * on load failure, renders a dismissible dialog with Retry + Reload recovery.
 */
export function renderLazyOverlay<K extends string>(
  registry: LazyViewLoader<K>,
  key: K,
  renderLoaded: () => TemplateResult,
  options: RenderLazyOverlayOptions = {},
): TemplateResult | typeof nothing {
  const state = registry.getState(key);
  if (state.status === 'loaded') return renderLoaded();
  if (state.status === 'idle' || (state.status === 'loading' && options.host)) {
    const loading = registry.load(key);
    if (options.host) scheduleHostUpdateOnSettle(options.host, key, loading);
  }
  if (state.status === 'error') {
    return html`
      <div
        class="fa-lazy-overlay-backdrop"
        data-lazy-overlay-error=${key}
        style="position:fixed;inset:0;z-index:1300;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,0.62);"
        @click=${(event: Event) => {
          if (event.target === event.currentTarget) options.onClose?.();
        }}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            options.onClose?.();
          }
        }}
      >
        <section
          role="dialog"
          aria-modal="true"
          aria-label=${registry.getLabel(key)}
          tabindex="-1"
          style="width:min(520px,100%);background:var(--color-bg-surface,#14141f);border:1px solid var(--color-bg-card-hover,#2a2a44);border-radius:10px;padding:16px;color:var(--color-text-primary,#e0e0e8);box-shadow:0 18px 48px rgba(0,0,0,0.45);"
          @click=${(event: Event) => event.stopPropagation()}
        >
          <div
            style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px;"
          >
            <strong style="font-family:var(--font-mono,monospace);font-size:13px;"
              >${registry.getLabel(key)}</strong
            >
            ${options.onClose
              ? html`<button
                  type="button"
                  data-lazy-overlay-close=${key}
                  style="padding:4px 10px;border:1px solid var(--color-bg-card-hover,#2a2a44);border-radius:6px;background:transparent;color:inherit;font-family:var(--font-mono,monospace);font-size:12px;cursor:pointer;"
                  @click=${() => options.onClose?.()}
                >
                  ${options.closeLabel ?? 'Close'}
                </button>`
              : nothing}
          </div>
          ${renderLazyView(registry, key, renderLoaded, options.host, options.onRetrySuccess)}
        </section>
      </div>
    `;
  }
  return nothing;
}
