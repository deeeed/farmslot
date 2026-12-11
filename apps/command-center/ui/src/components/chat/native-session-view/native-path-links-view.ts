import { Methods, type NativeWorkspaceResolveResult } from '@farmslot/protocol';
import type { NativeTimelineEntry } from '@farmslot/protocol/client-cache';

import { nativeWorkerViewPin } from '../native-worker-target.js';
import { workspaceParams } from '../native-workspace/workspace-io.js';

import { NativePathLinks } from './native-path-links.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

const viewLinks = new WeakMap<NativeSessionViewState, NativePathLinks>();

/** Resolved targets for the relative paths in a message of `host`, or none without a workspace. */
export function nativeMessagePathTargets(
  host: NativeSessionViewState,
  entry: NativeTimelineEntry,
  text: string,
): ReadonlyMap<string, string> | undefined {
  const session = host.session;
  if (!host.workspaceAllowed || !session) return undefined;
  let links = viewLinks.get(host);
  if (!links) {
    links = new NativePathLinks(
      (target, paths, baseDirs) =>
        host.api.request<NativeWorkspaceResolveResult>(
          Methods.NATIVE_SESSION_WORKSPACE_RESOLVE,
          workspaceParams(target, { paths, baseDirs }),
        ),
      () => host.requestUpdate(),
    );
    viewLinks.set(host, links);
  }
  return links.targets(
    {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      worker: host.worker ? nativeWorkerViewPin(host.worker) : undefined,
      approvalMode: host.approvalMode,
    },
    host.timeline(),
    entry,
    text,
  );
}
