import { lazy, Suspense } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  type DropItem,
  nativeSessionPrKey,
  sessionDropCountLabel,
  type SessionWorkLinkItem,
  sessionWorkLinkItems,
  type WorkPanelTab,
} from '@farmslot/protocol';
import {
  WORK_DIRTY_WORDS,
  WORK_PR_CI,
  workBranch,
  workGitView,
  type WorkPrEvidence,
  workPrEvidence,
  workReadParams,
} from '@farmslot/protocol/native-session-models';

import { LinkedWork, useOpenLinkedWork } from './NativeLinkedWork';
import {
  Card,
  Fact,
  Pill,
  TONE_COLOR,
  workInspectorStyles as styles,
  type WorkInspectorTabProps,
} from './NativeWorkInspectorTabs';

// The diff and file views load with this tab, never with the chat.
const NativeWorkWorkspace = lazy(() =>
  import('./NativeWorkWorkspace').then((module) => ({ default: module.NativeWorkWorkspace })),
);

/** Drops named under a PR; the Proofs tab lists all of them. */
const PR_DROPS_SHOWN = 3;

function GitCard({ detail }: Pick<WorkInspectorTabProps, 'detail'>) {
  const git = detail?.git;
  if (!git)
    return (
      <Card title="Branch">
        <Text style={styles.muted}>Not read yet.</Text>
      </Card>
    );
  const { signature, ahead, diff, dirty } = workGitView(git);
  const hidden = git.dirtyCount - git.dirtyFiles.length;
  return (
    <Card title="Branch" testID="companion-work-git">
      <View style={styles.row}>
        <Text style={styles.mono}>
          {git.branch ?? 'detached HEAD'} @ {git.headSha.slice(0, 7)}
        </Text>
        <Pill label={signature.label} tone={signature.tone} />
      </View>
      <Text style={styles.text}>{ahead}</Text>
      {diff ? (
        <Text style={styles.muted}>
          <Text style={{ color: TONE_COLOR.ok }}>+{diff.added}</Text>{' '}
          <Text style={{ color: TONE_COLOR.fail }}>−{diff.deleted}</Text> · {diff.files}
        </Text>
      ) : null}
      <Text style={styles.text}>{dirty}</Text>
      {git.dirtyFiles.map(({ path, status }) => (
        <Fact key={path} label={path} value={WORK_DIRTY_WORDS[status] ?? status} />
      ))}
      {hidden > 0 ? <Text style={styles.muted}>and {hidden} more</Text> : null}
    </Card>
  );
}

/** The node's verdict and the Drops of one PR, each a press away. */
function PrEvidence({
  evidence: { proof, drops },
  onTab,
  onOpen,
}: {
  evidence: WorkPrEvidence<SessionWorkLinkItem>;
  onTab: (tab: WorkPanelTab) => void;
  onOpen: (item: SessionWorkLinkItem) => void;
}) {
  if (!proof && !drops.length) return null;
  const more = drops.length - PR_DROPS_SHOWN;
  return (
    <View testID="companion-work-pr-evidence" style={styles.stepBody}>
      {proof ? (
        <Pressable
          testID="companion-work-pr-proof"
          accessibilityRole="button"
          accessibilityLabel={`${proof.label}. Open Proofs`}
          style={styles.action}
          onPress={() => onTab('proofs')}
        >
          <Pill {...proof} />
        </Pressable>
      ) : null}
      {drops.length ? (
        <Text testID="companion-work-pr-drop-count" style={styles.muted}>
          {sessionDropCountLabel(drops.length)}
        </Text>
      ) : null}
      {drops.slice(-PR_DROPS_SHOWN).map((drop) => (
        <Pressable
          key={drop.id}
          testID={`companion-work-pr-drop-${drop.id}`}
          accessibilityRole="link"
          style={styles.action}
          onPress={() => onOpen(drop)}
        >
          <Text style={styles.link}>{drop.label}</Text>
        </Pressable>
      ))}
      {more > 0 ? (
        <Pressable accessibilityRole="button" style={styles.action} onPress={() => onTab('proofs')}>
          <Text style={styles.link}>{more} more</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function GitTab(props: WorkInspectorTabProps & { onTab: (tab: WorkPanelTab) => void }) {
  const { session, work, detail, links, onClose, onTab } = props;
  const { open, error } = useOpenLinkedWork(onClose);
  const workLinks = links?.workLinks ?? session.workLinks;
  const branch = workBranch(session, work, detail);
  const items = sessionWorkLinkItems(workLinks);
  const ci = new Map(links?.prs.map((pr) => [nativeSessionPrKey(pr), pr.ci]));
  const renderRow = (item: SessionWorkLinkItem) => {
    const state = item.kind === 'pr' ? ci.get(item.id) : undefined;
    return (
      <Pressable
        key={`${item.kind}:${item.id}`}
        accessibilityRole="link"
        disabled={!item.url && item.kind !== 'drop'}
        style={styles.action}
        onPress={() => open(item)}
      >
        <Text style={[styles.link, styles.grow]}>{item.label}</Text>
        {state ? (
          <Pill testID="companion-work-pr-ci" {...WORK_PR_CI[state]} />
        ) : item.kind === 'pr' ? (
          <Text style={styles.muted}>CI not monitored</Text>
        ) : null}
      </Pressable>
    );
  };
  const renderLinks = (rows: readonly SessionWorkLinkItem[], drops?: readonly DropItem[]) => {
    const evidence = workPrEvidence(workLinks, rows, drops, work, branch);
    const prs = rows.filter(({ kind }) => kind === 'pr');
    const other = rows.filter(({ kind }) => kind === 'drop' || kind === 'ticket');
    return (
      <>
        <Card title="Pull requests" testID="companion-work-prs">
          {prs.length ? (
            prs.map((item) => {
              const own = evidence.get(item.id);
              return (
                <View key={item.id}>
                  {renderRow(item)}
                  {own ? <PrEvidence evidence={own} onTab={onTab} onOpen={open} /> : null}
                </View>
              );
            })
          ) : (
            <Text style={styles.muted}>No linked pull request.</Text>
          )}
        </Card>
        <Card title="Drops and tickets">
          {other.length ? other.map(renderRow) : <Text style={styles.muted}>None linked.</Text>}
        </Card>
      </>
    );
  };
  return (
    <>
      <Suspense fallback={null}>
        <NativeWorkWorkspace
          session={session}
          links={workLinks}
          branch={branch}
          revision={workReadParams(session, work).revision}
          onClose={onClose}
        />
      </Suspense>
      <GitCard detail={detail} />
      {error ? <Text style={[styles.text, { color: TONE_COLOR.fail }]}>{error}</Text> : null}
      <LinkedWork items={items}>{renderLinks}</LinkedWork>
      {links?.children.length ? (
        <Card title="Child sessions">
          {links.children.map(({ key, title, state }) => (
            <Fact key={key} label={title} value={state} />
          ))}
        </Card>
      ) : null}
    </>
  );
}
