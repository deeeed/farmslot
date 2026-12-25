import { type Href, router } from 'expo-router';
import { lazy, Suspense, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  type FleetStatusResult,
  isSlotEligibleForManualSession,
  Methods,
  type NativeSessionInfo,
  type NativeSessionWorkLinks,
  type NativeWorkspaceChangesResult,
  type NativeWorkspaceDiffResult,
  type NativeWorkspaceDiffScope,
  type NativeWorkspaceListResult,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';
import {
  WORK_DIRTY_WORDS,
  type WorkSlotTarget,
  workSlotTarget,
} from '@farmslot/protocol/native-session-models';

import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { nativeFileRouteParams } from '../../../lib/native-workspace-target';
import { getResourceNativeOwnerId } from '../../../lib/resource-cache';

import { Card, TONE_COLOR, workInspectorStyles as styles } from './NativeWorkInspectorTabs';

const NativeDiffView = lazy(() =>
  import('../../native-files/NativeDiffView').then((module) => ({
    default: module.NativeDiffView,
  })),
);

type WorkspaceView = NativeWorkspaceDiffScope | 'files';
type Target = Pick<NativeSessionInfo, 'id' | 'executionNodeId' | 'cwd'>;

/** One read of the session's own folder, through the node that owns it. */
function useWorkspaceRead<T>(session: Target, method: string, params: Record<string, string>) {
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
                  ? (WORK_DIRTY_WORDS[status] ?? status)
                  : `+${additions} −${deletions ?? 0}`}
              </Text>
            </Pressable>
            {expanded ? (
              <>
                <FileDiff session={session} path={path} scope={scope} />
                {status === 'D' ? null : (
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

/** The PR board starts the PR in a slot of its project; without a PR, a free slot itself opens. */
function slotHref(target: WorkSlotTarget, freeSlot: string | undefined): Href {
  const slotId = target.kind === 'slot' ? target.slotId : freeSlot;
  if (target.kind === 'project' && target.pr)
    return {
      pathname: '/(tabs)/prs',
      params: { pr: String(target.pr.number), repo: target.pr.repo },
    };
  return slotId
    ? { pathname: '/workspace/slot/[slotId]/slot', params: { slotId } }
    : '/(tabs)/fleet';
}

function SlotAction({ target, go }: { target: WorkSlotTarget; go: (href: Href) => void }) {
  const project = target.kind === 'project' && !target.pr ? target.project : undefined;
  const query = useMemo(
    () => (project ? resourceQuery<FleetStatusResult>(Methods.FLEET_STATUS) : undefined),
    [project],
  );
  const free = useResourceQuery(query).data?.fleet.slots.find(
    (slot) => slot.project === project && isSlotEligibleForManualSession(slot),
  )?.slot;
  const hint =
    target.kind === 'slot'
      ? ''
      : target.pr
        ? `Pull requests, at ${target.target}`
        : free
          ? `Free slot ${free}`
          : 'No free slot. Opens Fleet.';
  return (
    <Pressable
      testID="companion-work-open-slot"
      accessibilityRole="button"
      style={styles.action}
      onPress={() => go(slotHref(target, free))}
    >
      <Text style={[styles.link, styles.grow]}>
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
  onClose,
}: {
  session: NativeSessionInfo;
  links?: NativeSessionWorkLinks;
  onClose: () => void;
}) {
  const [view, setView] = useState<WorkspaceView>('working-tree');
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
      {target ? <SlotAction target={target} go={go} /> : null}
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
        <Files session={session} onFile={openFile} />
      ) : (
        <Changes key={view} session={session} scope={view} onFile={openFile} />
      )}
    </Card>
  );
}
