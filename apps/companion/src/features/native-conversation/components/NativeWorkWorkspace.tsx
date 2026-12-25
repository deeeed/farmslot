import { type Href, router } from 'expo-router';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  type FleetStatusResult,
  Methods,
  type NativeSessionInfo,
  type NativeSessionWorkLinks,
  type NativeWorkspaceChangesResult,
  type NativeWorkspaceDiffResult,
  type NativeWorkspaceDiffScope,
  type NativeWorkspaceListResult,
  type SlotStatus,
  type WorkbenchPrDetail,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';
import {
  freeProjectSlot,
  WORK_DIRTY_WORDS,
  workDirtyWord,
  type WorkSlotTarget,
  workSlotTarget,
} from '@farmslot/protocol/native-session-models';

import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { nativeFileRouteParams } from '../../../lib/native-workspace-target';
import { getResourceCache, getResourceNativeOwnerId } from '../../../lib/resource-cache';

import { Card, TONE_COLOR, workInspectorStyles as styles } from './NativeWorkInspectorTabs';

const NativeDiffView = lazy(() =>
  import('../../native-files/NativeDiffView').then((module) => ({
    default: module.NativeDiffView,
  })),
);

type WorkspaceView = NativeWorkspaceDiffScope | 'files';
type Target = Pick<NativeSessionInfo, 'id' | 'executionNodeId' | 'cwd'> & {
  /** Moves whenever the agent writes its unit. */
  revision?: number;
};

/** One read of the session's own folder, through the node that owns it. */
function useWorkspaceRead<T>(
  { revision, ...session }: Target,
  method: string,
  params: Record<string, string>,
) {
  const { id: sessionId, executionNodeId } = session;
  const owner = getResourceNativeOwnerId();
  const key = JSON.stringify(params);
  const query = useMemo(
    () =>
      owner
        ? nativeObservationQuery<T>(
            method,
            { sessionId, executionNodeId, ...(JSON.parse(key) as Record<string, string>) },
            owner,
          )
        : undefined,
    [executionNodeId, key, method, owner, sessionId],
  );
  const read = useRef({ query, revision });
  useEffect(() => {
    const last = read.current;
    read.current = { query, revision };
    // The unit moved, so its files probably did too. A new query reads by itself.
    if (query && last.query === query && last.revision !== revision)
      void getResourceCache()?.retry(query);
  }, [query, revision]);
  return useResourceQuery(query);
}

function Pending({ error }: { error?: { message: string } }) {
  return error ? (
    <Text style={[styles.text, { color: TONE_COLOR.fail }]}>{error.message}</Text>
  ) : (
    <Text style={styles.muted}>Loading…</Text>
  );
}

function FileDiff({
  session,
  path,
  scope,
}: {
  session: Target;
  path: string;
  scope: NativeWorkspaceDiffScope;
}) {
  const { data, error } = useWorkspaceRead<NativeWorkspaceDiffResult>(
    session,
    Methods.NATIVE_SESSION_WORKSPACE_DIFF,
    { path, scope },
  );
  if (!data) return <Pending error={error} />;
  if (!data.diff) return <Text style={styles.muted}>No text changes.</Text>;
  return (
    <Suspense fallback={<Pending />}>
      <NativeDiffView diffText={data.diff} title={path} source="turn" root={session.cwd} />
    </Suspense>
  );
}

function Changes({
  session,
  scope,
  onFile,
}: {
  session: Target;
  scope: NativeWorkspaceDiffScope;
  onFile: (path: string) => void;
}) {
  const [open, setOpen] = useState('');
  const { data, error } = useWorkspaceRead<NativeWorkspaceChangesResult>(
    session,
    Methods.NATIVE_SESSION_WORKSPACE_CHANGES,
    { scope },
  );
  if (!data) return <Pending error={error} />;
  if (data.repository === false)
    return <Text style={styles.muted}>This folder is not a git repository.</Text>;
  if (!data.files.length) return <Text style={styles.muted}>No changes.</Text>;
  return (
    <>
      {data.files.map(({ path, status, additions, deletions }) => {
        const expanded = open === path;
        return (
          <View key={path} style={styles.stack}>
            <Pressable
              testID={`companion-work-change-${path}`}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              style={styles.action}
              onPress={() => setOpen(expanded ? '' : path)}
            >
              <Text style={[styles.mono, styles.grow]}>{path}</Text>
              <Text style={styles.muted}>
                {additions === undefined
                  ? workDirtyWord(status)
                  : `+${additions} −${deletions ?? 0}`}
              </Text>
            </Pressable>
            {expanded ? (
              <>
                <FileDiff session={session} path={path} scope={scope} />
                {workDirtyWord(status) === WORK_DIRTY_WORDS.D ? null : (
                  <Pressable
                    accessibilityRole="link"
                    style={styles.action}
                    onPress={() => onFile(path)}
                  >
                    <Text style={styles.link}>Open file</Text>
                  </Pressable>
                )}
              </>
            ) : null}
          </View>
        );
      })}
      {data.truncated ? <Text style={styles.muted}>More files changed.</Text> : null}
    </>
  );
}

function Files({ session, onFile }: { session: Target; onFile: (path: string) => void }) {
  const [folder, setFolder] = useState('.');
  const { data, error } = useWorkspaceRead<NativeWorkspaceListResult>(
    session,
    Methods.NATIVE_SESSION_WORKSPACE_LIST,
    { path: folder },
  );
  const parent = folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '.';
  return (
    <>
      {folder === '.' ? null : (
        <Pressable
          testID="companion-work-folder-up"
          accessibilityRole="button"
          style={styles.action}
          onPress={() => setFolder(parent)}
        >
          <Text style={styles.link}>↑ {folder}</Text>
        </Pressable>
      )}
      {data ? (
        data.entries.map(({ path, name, directory }) => (
          <Pressable
            key={path}
            testID={`companion-work-entry-${path}`}
            accessibilityRole={directory ? 'button' : 'link'}
            style={styles.action}
            onPress={() => (directory ? setFolder(path) : onFile(path))}
          >
            <Text style={styles.mono}>{directory ? `${name}/` : name}</Text>
          </Pressable>
        ))
      ) : (
        <Pending error={error} />
      )}
      {data?.truncated ? <Text style={styles.muted}>Not every entry is listed.</Text> : null}
    </>
  );
}

/** A free slot of the project first; else the board of a watched PR; else nothing to open. */
function slotAction(
  target: WorkSlotTarget,
  { slots, failed, watched }: { slots?: readonly SlotStatus[]; failed: boolean; watched: boolean },
): { href?: Href; hint: string } {
  const slot = (slotId: string): Href => ({
    pathname: '/workspace/slot/[slotId]/slot',
    params: { slotId },
  });
  if (target.kind === 'slot') return { href: slot(target.slotId), hint: '' };
  const { pr, branch } = target;
  const free = freeProjectSlot(slots, target.project);
  if (free) {
    const work = pr ? `PR #${pr.number}` : branch;
    return { href: slot(free), hint: work ? `Free: ${free}, for ${work}` : `Free: ${free}` };
  }
  if (!slots && !failed) return { hint: 'Looking for a free slot…' };
  const why = slots ? 'No free slot now' : 'Slots could not be read';
  if (!pr || !watched) return { hint: why };
  return {
    href: { pathname: '/(tabs)/prs', params: { pr: String(pr.number), repo: pr.repo } },
    hint: `${why}. Opens PR #${pr.number}`,
  };
}

function SlotAction({
  target,
  watchedPrs,
  go,
}: {
  target: WorkSlotTarget;
  watchedPrs: readonly WorkbenchPrDetail[];
  go: (href: Href) => void;
}) {
  const query = useMemo(
    () =>
      target.kind === 'project'
        ? resourceQuery<FleetStatusResult>(Methods.FLEET_STATUS)
        : undefined,
    [target.kind],
  );
  const { data, error } = useResourceQuery(query);
  const pr = target.kind === 'project' ? target.pr : undefined;
  const { href, hint } = slotAction(target, {
    slots: data?.fleet.slots,
    failed: Boolean(error),
    watched: watchedPrs.some(
      ({ ci, repo, number }) => ci && pr?.repo === repo && pr.number === number,
    ),
  });
  return (
    <Pressable
      testID="companion-work-open-slot"
      accessibilityRole="button"
      accessibilityState={{ disabled: !href }}
      disabled={!href}
      style={styles.action}
      onPress={() => href && go(href)}
    >
      <Text style={[href ? styles.link : styles.muted, styles.grow]}>
        {target.kind === 'slot' ? `Open slot ${target.slotId}` : 'Open in project slot'}
      </Text>
      <Text style={styles.muted}>{hint}</Text>
    </Pressable>
  );
}

/** The session's folder, with or without a pool slot: its project, changes, diffs and files. */
export function NativeWorkWorkspace({
  session,
  links,
  prs = [],
  onClose,
}: {
  session: NativeSessionInfo;
  links?: NativeSessionWorkLinks;
  /** The linked PRs with the CI of those a monitor watches. */
  prs?: readonly WorkbenchPrDetail[];
  onClose: () => void;
}) {
  const [view, setView] = useState<WorkspaceView>('working-tree');
  const folder = { ...session, revision: session.observableWork?.updatedAt };
  const target = workSlotTarget(session, links);
  const go = (href: Href) => {
    onClose();
    router.push(href);
  };
  const openFile = (path: string) =>
    go({
      pathname: '/native-file',
      params: {
        ...nativeFileRouteParams(
          { sessionId: session.id, executionNodeId: session.executionNodeId, cwd: session.cwd },
          { path },
        ),
      },
    });
  return (
    <Card title="Workspace" testID="companion-work-workspace">
      <Text testID="companion-work-project" style={styles.text}>
        {session.project ? `Project ${session.project.label}` : 'No matching project'}
      </Text>
      <Text style={styles.mono}>{session.cwd}</Text>
      {target ? <SlotAction target={target} watchedPrs={prs} go={go} /> : null}
      <SegmentedControl
        size="sm"
        options={[
          { value: 'working-tree', label: 'Changes', testID: 'companion-work-view-changes' },
          { value: 'branch', label: 'Branch diff', testID: 'companion-work-view-branch' },
          { value: 'files', label: 'Files', testID: 'companion-work-view-files' },
        ]}
        value={view}
        onChange={setView}
      />
      {view === 'files' ? (
        <Files session={folder} onFile={openFile} />
      ) : (
        <Changes key={view} session={folder} scope={view} onFile={openFile} />
      )}
    </Card>
  );
}
