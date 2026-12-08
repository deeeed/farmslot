import type { ReactiveControllerHost } from 'lit';

import type { NativeWorkerControlTarget, NativeWorkspaceReadResult } from '@farmslot/protocol';

import { classifyWorkspaceFile } from '../../shared/workspace-file-preview.js';

import {
  buildNativeWorkspaceMediaUrl,
  needsAuthorizedMediaGrant,
  resolveNativeWorkspacePlaybackUrl,
  utf8ToBase64,
} from './workspace-media.js';

export interface MediaTarget {
  sessionId: string;
  executionNodeId: string;
  worker?: NativeWorkerControlTarget;
  scopeKey: string;
}

/** Owns grant minting, retry-on-expiry, and per-file media metadata reset outside `render()`. */
export class WorkspaceMediaState {
  dimensions?: { width: number; height: number };
  duration?: number;
  rate = 1;
  url = '';
  loadError = '';
  private urlKey = '';
  private grantRetried = false;
  private abort?: AbortController;

  constructor(private readonly host: ReactiveControllerHost) {}

  dispose(): void {
    this.abort?.abort();
    this.abort = undefined;
    this.urlKey = '';
  }

  markLoaded(): void {
    this.grantRetried = false;
  }

  private keyFor(target: MediaTarget, source: NativeWorkspaceReadResult): string {
    return `${target.scopeKey}\u001f${source.externalSource ? 'ext' : 'ws'}\u001f${source.path}\u001f${source.sizeBytes ?? ''}\u001f${source.encoding ?? ''}`;
  }

  private baseUrl(target: MediaTarget, source: NativeWorkspaceReadResult): string {
    return buildNativeWorkspaceMediaUrl({
      sessionId: target.sessionId,
      executionNodeId: target.executionNodeId,
      path: source.path,
      worker: target.worker,
      external: Boolean(source.externalSource),
    });
  }

  private fetchGrant(baseUrl: string, key: string): void {
    this.abort?.abort();
    const controller = new AbortController();
    this.abort = controller;
    void resolveNativeWorkspacePlaybackUrl(baseUrl, controller.signal)
      .then((resolved) => {
        if (!controller.signal.aborted && this.urlKey === key) {
          this.url = resolved;
          this.loadError = '';
          this.host.requestUpdate();
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && this.urlKey === key) {
          this.loadError = error instanceof Error ? error.message : String(error);
          this.host.requestUpdate();
        }
      });
  }

  sync(target: MediaTarget, source: NativeWorkspaceReadResult | undefined): void {
    const kind = source ? classifyWorkspaceFile(source) : undefined;
    const needsStream =
      kind === 'image' ||
      kind === 'svg' ||
      kind === 'audio' ||
      kind === 'video' ||
      kind === 'pdf' ||
      kind === 'binary';
    if (!source || !needsStream) {
      if (this.urlKey) {
        this.dispose();
        this.urlKey = '';
        this.url = '';
        this.loadError = '';
        this.grantRetried = false;
      }
      return;
    }
    const nextKey = this.keyFor(target, source);
    if (this.urlKey === nextKey) return;
    this.dispose();
    this.urlKey = nextKey;
    this.dimensions = undefined;
    this.duration = undefined;
    this.loadError = '';
    this.rate = 1;
    this.url = '';
    this.grantRetried = false;
    if (kind === 'svg' || (kind === 'image' && source.encoding === 'base64' && source.content)) {
      return;
    }
    const baseUrl = this.baseUrl(target, source);
    if (needsAuthorizedMediaGrant(baseUrl)) this.fetchGrant(baseUrl, nextKey);
    else this.url = baseUrl;
  }

  resolveSrc(target: MediaTarget, source: NativeWorkspaceReadResult): string {
    const kind = classifyWorkspaceFile(source);
    if (kind === 'svg') return `data:image/svg+xml;base64,${utf8ToBase64(source.content)}`;
    if (kind === 'image' && source.encoding === 'base64' && source.content) {
      return `data:${source.mimeType || 'image/png'};base64,${source.content}`;
    }
    const baseUrl = this.baseUrl(target, source);
    if (this.url) return this.url;
    return needsAuthorizedMediaGrant(baseUrl) ? '' : baseUrl;
  }

  handleLoadError(
    target: MediaTarget,
    source: NativeWorkspaceReadResult,
    fallbackMessage: string,
  ): void {
    const baseUrl = this.baseUrl(target, source);
    if (needsAuthorizedMediaGrant(baseUrl) && !this.grantRetried) {
      this.grantRetried = true;
      this.url = '';
      this.loadError = '';
      this.host.requestUpdate();
      this.fetchGrant(baseUrl, this.keyFor(target, source));
      return;
    }
    this.loadError = fallbackMessage;
    this.host.requestUpdate();
  }
}
