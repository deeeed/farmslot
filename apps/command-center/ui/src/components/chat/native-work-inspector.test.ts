import assert from 'node:assert/strict';
import test from 'node:test';

import { nothing, type PropertyValues, type ReactiveController } from 'lit';

import {
  DEFAULT_TEST_FILE_MATCHER,
  emptyNativeSessionWorkLinks,
  Methods,
  type NativeSessionInfo,
  type NativeSessionObservableWork,
  type NativeSessionWorkDetail,
  type WorkbenchEntityDetail,
} from '@farmslot/protocol';
import { workHistoryItems } from '@farmslot/protocol/native-session-models';

import '../../testing/page-globals.js';

import { installFakeGateway } from '../../testing/fake-gateway.js';
import { litBinding, litBindings, litButtonClick, litText } from '../../testing/lit-text.js';
import { ObservableWorkStrip } from '../shared/observable-work-strip.js';

import { linkedWorkItems } from './native-linked-work-bar.js';
import { NativeWorkBar } from './native-work-bar.js';
import { NativeWorkInspector } from './native-work-inspector.js';
import { renderGitTab, slotAction, type WorkGitTabData } from './native-work-inspector-git.js';
import {
  renderHealthTab,
  renderProofsTab,
  renderStepsTab,
  renderWorkHistory,
} from './native-work-inspector-tabs.js';

const HEAD = 'a1b2c3d4e5f6';
const LOG = { name: 'run.log', sha256: 'd'.repeat(64), bytes: 2048 };
const work: NativeSessionObservableWork = {
  id: 'c'.repeat(32),
  title: 'Ship it',
  state: 'running',
  done: 1,
  total: 2,
  currentStep: 'Test',
  steps: [
    { id: 'a', title: 'Plan', status: 'done' },
    { id: 'b', title: 'Test', status: 'in_progress' },
  ],
  verifiedPass: true,
  freshness: 'verified',
  headSha: HEAD,
  updatedAt: 1,
  seq: 2,
};
const session: NativeSessionInfo = {
  id: '11111111-1111-4111-8111-111111111111',
  generation: 'gen-1',
  hostPid: 1,
  runner: 'claude',
  nativeSessionId: 'conversation',
  ownerPrincipalId: 'owner',
  executionNodeId: 'node-a',
  accountContextId: 'ambient',
  cwd: '/dev/app',
  executable: 'claude',
  version: '1',
  mode: 'default',
  accountMode: 'native',
  state: 'running',
  capabilities: {
    modes: ['default'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
  },
};
const detail: NativeSessionWorkDetail = {
  summary: work,
  steps: [
    { id: 'a', title: 'Plan', status: 'done', note: 'Agreed on it', files: ['src/plan.ts'] },
    { id: 'b', title: 'Test', status: 'in_progress' },
  ],
  asks: [
    {
      id: 'q3',
      status: 'resolved',
      prompt: 'Keep rows?',
      options: [{ key: 'yes', label: 'Yes, keep' }],
      chosen: 'yes',
      at: '2026-01-01T00:00:00.000Z',
    },
  ],
  proof: {
    digest: 'e'.repeat(64),
    headSha: HEAD,
    byteIntegrity: 'verified',
    targetMatch: 'match',
    executionOutcome: 'passed',
    reasons: [],
    run: {
      command: 'yarn test',
      exitCode: 0,
      headSha: HEAD,
      dirty: false,
      log: LOG,
      attachments: [],
    },
    checks: [{ name: 'Lint', status: 'pass' }],
    breakPaths: { caught: 3, total: 3 },
    reviewVerdict: 'approved',
  },
  git: {
    branch: 'feat/x',
    headSha: HEAD,
    base: 'origin/main',
    ahead: 2,
    diffstat: { added: 30, deleted: 10, files: 4 },
    dirtyFiles: [{ path: 'src/a.ts', status: 'M' }],
    dirtyCount: 3,
    signature: { kind: 'ssh', status: 'valid' },
  },
};
const data: WorkGitTabData = {
  testFilter: {
    hides: () => false,
    matcher: DEFAULT_TEST_FILE_MATCHER,
    renderControls: () => nothing,
  },
  session,
  work,
  detail,
  items: [],
  now: 2,
};
const flat = (value: unknown) => litText(value).replace(/\s+/g, ' ');

test('a step opens in place to its note and files, and one with nothing more stays shut', () => {
  const toggled: string[] = [];
  const closed = renderStepsTab(data, new Set(), (id) => toggled.push(id));
  assert.match(flat(closed), /Plan.*Test/);
  assert.doesNotMatch(flat(closed), /Agreed on it|src\/plan\.ts/);
  const open = flat(renderStepsTab(data, new Set(['a', 'b']), () => {}));
  assert.match(open, /Agreed on it.*src\/plan\.ts/);
  assert.equal(open.match(/work-step-detail/g)?.length, 1);
});

test('proofs keep the node checks apart from the report, and open one piece of evidence', () => {
  const opened: string[] = [];
  const preview = { toggle: (sha: string) => void opened.push(sha) };
  const tab = renderProofsTab(data, preview);
  assert.match(flat(tab), /work-node-checks.*work-reported-checks.*Lint.*yarn test.*run\.log/);
  assert.doesNotMatch(flat(tab), /work-artifact-preview/);
  litButtonClick(tab, 'work-artifact-open')?.();
  assert.deepEqual(opened, [LOG.sha256]);
  const artifact = { ...LOG, kind: 'text' as const, text: 'all green', truncated: true };
  assert.match(
    flat(renderProofsTab(data, { ...preview, open: LOG.sha256, artifact })),
    /all green.*Cut to 64 KB/,
  );
  assert.match(
    flat(renderProofsTab(data, { ...preview, open: LOG.sha256, error: 'gone' })),
    /gone/,
  );
  assert.match(
    flat(renderProofsTab({ ...data, detail: { ...detail, proof: undefined } }, preview)),
    /work-no-proof/,
  );
});

test('a proof read before the row moved is shown without a verdict', () => {
  const moved = {
    ...work,
    verifiedPass: false,
    freshness: 'stale' as const,
    headSha: 'b'.repeat(12),
  };
  const text = flat(renderProofsTab({ ...data, work: moved }, { toggle: () => {} }));
  assert.match(text, /Updating.*Reported by the agent.*yarn test/);
  assert.doesNotMatch(text, /Verified|work-node-checks/);
});

test('git shows the branch, what is dirty beyond the list, and CI only for a monitored PR', () => {
  const pr = (number: number) => ({
    host: 'github.com',
    repo: 'acme/app',
    number,
    url: `https://github.com/acme/app/pull/${number}`,
  });
  const attached = { source: 'manual' as const, attachedAt: '2026-01-01T00:00:00.000Z' };
  const links: WorkbenchEntityDetail = {
    workLinks: {
      ...emptyNativeSessionWorkLinks(),
      prs: [
        { ...pr(7), ...attached },
        { ...pr(8), ...attached },
        { ...pr(7), host: 'git.example.com', ...attached },
      ],
    },
    leases: [],
    executions: [],
    children: [],
    prs: [{ ...pr(7), ci: 'pass' }, pr(8)],
  };
  const items = linkedWorkItems(links.workLinks);
  const text = flat(renderGitTab({ ...data, links, items }, () => {}));
  assert.match(text, /feat\/x @ a1b2c3d.*\+30.*−10.*src\/a\.ts.*modified.*and 2 more/);
  assert.match(
    text,
    /acme\/app#7.*data-ci=pass.*acme\/app#8.*CI not monitored.*acme\/app#7.*CI not monitored/,
  );
  assert.equal(text.match(/data-ci=pass/g)?.length, 1, 'not lent to the same number elsewhere');
});

test('a worktree outside the pool opens its files, its diffs and a slot of its project', () => {
  const project = { id: 'app-farm', label: 'app', repo: 'acme/app' };
  const workLinks = { ...emptyNativeSessionWorkLinks(), repo: 'acme/app', branch: 'feat/x' };
  const show = (extra: Partial<NativeSessionInfo>, more: Partial<WorkGitTabData> = {}) =>
    flat(
      renderGitTab({ ...data, ...more, session: { ...session, workLinks, ...extra } }, () => {}),
    );
  const own = show({ project }, { changes: { files: [{ path: 'src/a.ts', status: ' M' }] } });
  assert.match(
    own,
    /Project app.*work-open-changes.*workbench=side.*work-open-files.*nativeFilesTab=files/,
  );
  assert.match(own, /1 uncommitted file<.*nativeFile=src%2Fa\.ts.*modified/);
  const clean = { ...data.detail!, git: { ...data.detail!.git!, dirtyCount: 0, dirtyFiles: [] } };
  const late = show(
    { project },
    { detail: clean, changes: { files: [{ path: 'b.ts', status: '??' }] } },
  );
  assert.match(late, /1 uncommitted file<.*nativeFile=b\.ts/, 'a file newer than the reading');
  assert.match(own, /Looking for a free slot/);
  assert.doesNotMatch(show({ project }), /nativeFile=/, 'display paths open nothing');
  assert.match(
    show({ project: { ...project, slotId: 'app-1' } }),
    /href=#slot\/app-1.*Open slot app-1/,
  );
  const none = show({});
  assert.match(none, /No matching project.*work-open-files/);
  assert.doesNotMatch(none, /work-open-slot|free slot/);

  const target = { kind: 'project', project: 'app-farm' } as const;
  assert.equal(
    slotAction({ ...target, pr: { repo: 'acme/app', number: 7 } }, undefined).href,
    '#dispatch?flow=pr-complete&ticket=acme%2Fapp%237&project=app-farm',
  );
  const full = slotAction({ ...target, branch: 'feat/x' }, []);
  assert.match(slotAction(target, undefined, true).hint ?? '', /could not be read/);
  assert.deepEqual([full.href, full.hint], [undefined, 'No slot of this project is free now.']);
});

test('attached Drops stand apart from the node checks, and under the PR they are about', () => {
  const pr = {
    host: 'github.com',
    repo: 'acme/app',
    number: 7,
    url: 'https://github.com/acme/app/pull/7',
  };
  const workLinks = {
    ...emptyNativeSessionWorkLinks(),
    repo: 'acme/app',
    branch: 'feat/x',
    prs: [
      {
        ...pr,
        branch: 'feat/x',
        source: 'manual' as const,
        attachedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    dropIds: ['drop-aaaa1111'],
  };
  const linked = { ...data, session: { ...session, workLinks }, items: linkedWorkItems(workLinks) };
  const preview = { toggle: () => {} };
  assert.match(
    flat(renderProofsTab(linked, preview)),
    /work-node-checks.*work-reported-checks.*work-drops.*Attached Drops \(1\).*did not check them.*#drops\?drop=drop-aaaa1111/,
  );
  const unproved = flat(
    renderProofsTab(
      { ...linked, detail: undefined, work: { ...work, freshness: undefined } },
      preview,
    ),
  );
  assert.match(unproved, /Nothing checked by the node yet.*work-drops/);
  assert.doesNotMatch(unproved, /No proof yet|Verified/);
  assert.doesNotMatch(flat(renderProofsTab(data, preview)), /work-drops/);

  const opened: string[] = [];
  const drop = {
    id: 'drop-aaaa1111',
    kind: 'text' as const,
    text: 'Proof for PR #7',
    principalId: 'p',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const tab = renderGitTab({ ...linked, drops: [drop] }, (name) => opened.push(name));
  assert.match(
    flat(tab),
    /acme\/app#7.*work-pr-evidence.*Verified @ a1b2c3d.*1 drop.*drop=drop-aaaa1111/,
  );
  litButtonClick(tab, 'work-pr-proof')?.();
  assert.deepEqual(opened, ['proofs']);
});

test('health offers Replace session only for a large log that may be rolled over', () => {
  const large = { ...session, journalBytes: 600 * 1024 * 1024 };
  let rolled = 0;
  const roll = () => void rolled++;
  const tab = renderHealthTab({ ...data, session: large }, roll);
  assert.match(flat(tab), /Keep rows\?.*Yes, keep/);
  assert.match(flat(tab), /data-testid="work-roll-over"[^>]*> Replace session </);
  litButtonClick(tab, 'work-roll-over')?.();
  assert.equal(rolled, 1);
  for (const none of [
    renderHealthTab({ ...data, session: large }, undefined),
    renderHealthTab({ ...data, session: { ...session, journalBytes: 1024 } }, roll),
  ])
    assert.doesNotMatch(flat(none), /work-roll-over/);
});

test('a chat without a unit gets no bar and no drawer', () => {
  assert.equal(new NativeWorkBar().render(), nothing);
  assert.equal(new NativeWorkInspector().render(), nothing);
});

test('Open chat links to the chat only where one is given, and closes the drawer', () => {
  const inspector = new NativeWorkInspector();
  inspector.session = session;
  inspector.work = work;
  assert.doesNotMatch(flat(inspector.render()), /work-inspector-open-chat/);
  inspector.chatHref = '#native?sessionId=lane';
  let closed = 0;
  inspector.addEventListener('close', () => void closed++);
  const link = inspector.render();
  assert.match(flat(link), /href=#native\?sessionId=lane.*Open chat.*work-inspector-close/);
  const click = litBinding(link, /work-inspector-open-chat"\s+@click=$/);
  assert.ok(typeof click === 'function');
  const plain = {
    type: 'click',
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  };
  click({ ...plain, metaKey: true });
  click({ ...plain, altKey: true });
  assert.equal(closed, 0, 'another tab or a download leaves this drawer open');
  click(plain);
  assert.equal(closed, 1);
});

test('the header shows the bar for live work and a chip once the chat has moved on', () => {
  const minute = (value: number) => new Date(Date.UTC(2026, 0, 1, 0, value)).toISOString();
  const show = (unit: NativeSessionObservableWork, turns: Partial<NativeSessionInfo>) => {
    const bar = new NativeWorkBar();
    bar.work = { ...unit, updatedAt: Date.parse(minute(10)) };
    bar.source = { session: { ...session, ...turns } };
    return flat(bar.render());
  };
  const newer = { turnStartedAt: minute(11), lastTurnStartedAt: minute(11) };
  const done = { ...work, state: 'done' as const, unitCount: 3 };
  for (const text of [
    show(work, newer),
    show(done, { state: 'idle', lastTurnStartedAt: minute(9) }),
  ]) {
    assert.match(text, /observable-work-strip/);
    assert.doesNotMatch(text, /work-chip/);
  }
  for (const text of [show(done, newer), show(done, { ...newer, state: 'idle' })]) {
    assert.match(text, /work-inspector-toggle.*work-chip.*Work · 3 done/);
    assert.doesNotMatch(text, /<observable-work-strip/);
  }
});

test('past units are picked with buttons, the current one first', () => {
  const past = { ...work, id: 'd'.repeat(32), title: 'Before', state: 'done' as const };
  const picked: string[] = [];
  const list = renderWorkHistory(workHistoryItems(work, [past, work]), (id) => picked.push(id));
  assert.match(flat(list), /Ship it.*Current.*Running.*Before.*Done/);
  assert.equal(flat(list).match(/<button/g)?.length, 2);
  assert.doesNotMatch(flat(list), /<select/);
  for (const click of litBindings(list, '@click=')) if (typeof click === 'function') click();
  assert.deepEqual(picked, [work.id, past.id]);
  assert.equal(
    renderWorkHistory(workHistoryItems(work, [work]), () => {}),
    nothing,
  );
});

/** Polls: how many event loop turns the client needs depends on Node and on the machine. */
async function until(what: string, reached: () => boolean): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!reached()) {
    assert.ok(performance.now() < deadline, `${what} never happened`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test('a past unit picked again is read again, not taken from the shared cache', async (t) => {
  const past = { ...work, id: 'd'.repeat(32), title: 'Before', state: 'done' as const };
  const fake = installFakeGateway(t);
  let intact = true;
  let silent = false;
  fake.responseForRequest = ({ method, params }) => {
    if (method !== Methods.NATIVE_SESSION_WORK_READ) return { payload: {} };
    if (silent) return undefined;
    const summary = {
      ...past,
      verifiedPass: intact,
      freshness: intact ? ('verified' as const) : ('unverified' as const),
    };
    const picked = JSON.stringify(params).includes(past.id);
    return {
      payload: { work: picked ? { ...detail, summary } : detail, history: [work, past] },
    };
  };
  const { gateway } = await import('../../gateway-client.js');
  const { initState } = await import('../../state.js');
  const { disposeResourceCache } = await import('../../resource-cache.js');
  fake.beforeRestore = async () => {
    gateway.disconnect();
    await disposeResourceCache();
  };
  initState();
  await gateway.setAuthCredentials({ token: 'test-secret' });
  gateway.connect();
  await until('the connection', () => gateway.connectionState === 'connected');

  // The element without a document: its controllers connect, and an update runs when asked.
  const controllers: ReactiveController[] = [];
  class Probe extends NativeWorkInspector {
    override addController(controller: ReactiveController): void {
      controllers.push(controller);
    }
    update(changed: PropertyValues<this>): string {
      this.willUpdate(changed);
      return flat(this.render());
    }
    async shows(what: RegExp): Promise<string> {
      await until(String(what), () => what.test(flat(this.render())));
      return flat(this.render());
    }
  }
  const inspector = new Probe();
  inspector.session = session;
  inspector.work = work;
  for (const controller of controllers) controller.hostConnected?.();
  t.after(() => controllers.forEach((controller) => controller.hostDisconnected?.()));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  /** The arrow key of the switcher, which has these two units. */
  const other = () => {
    t.mock.timers.tick(1_000);
    const press = litBindings(inspector.render(), '@keydown=')[1];
    assert.ok(typeof press === 'function');
    press({ key: 'ArrowDown', preventDefault() {} });
    return inspector.update(new Map());
  };
  const reads = () =>
    fake.sockets.at(-1)!.sent.filter(({ method }) => method === Methods.NATIVE_SESSION_WORK_READ)
      .length;
  const verified = /work-inspector-proof[^>]*>Verified/;
  const backToCurrent = async () => {
    const before = reads();
    assert.match(other(), /<h2>Ship it/);
    await until('the read of the current unit', () => reads() === before + 1);
    await inspector.shows(/<h2>Ship it.*work-inspector-proof[^>]*>Verified/);
  };

  inspector.update(new Map());
  await inspector.shows(/Ship it.*Current.*Before/);
  assert.match(other(), /<h2>Before/);
  await inspector.shows(verified);
  assert.equal(reads(), 2);
  inspector.update(new Map());
  // The cache sends a read in a microtask, so one turn of the loop shows whether there is any.
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(reads(), 2, 'an update without a pick reads nothing');
  await backToCurrent();
  // Its evidence goes away. Nothing held says Verified while the node is asked, or after.
  intact = false;
  silent = true;
  const before = reads();
  const asking = other();
  assert.match(asking, /<h2>Before/);
  assert.doesNotMatch(asking, verified);
  await until('the read of the past unit', () => reads() === before + 1);
  assert.doesNotMatch(inspector.update(new Map()), verified);
  silent = false;
  await backToCurrent();
  assert.doesNotMatch(other(), verified);
  const again = await inspector.shows(/work-inspector-proof[^>]*>Not verified/);
  assert.match(again, /<h2>Before/);
});

test('a row flags a stale proof and a large log, each only when it is so', () => {
  const strip = new ObservableWorkStrip();
  strip.work = { ...work, verifiedPass: false, freshness: 'stale' };
  strip.facts = { journalBytes: 600 * 1024 * 1024 };
  assert.match(flat(strip.render()), /work-stale.*work-journal/);
  assert.doesNotMatch(flat(strip.render()), /work-verified/);
  strip.work = work;
  strip.facts = { journalBytes: 1024 };
  assert.match(flat(strip.render()), /work-verified/);
  assert.doesNotMatch(flat(strip.render()), /work-stale|work-journal/);
});
