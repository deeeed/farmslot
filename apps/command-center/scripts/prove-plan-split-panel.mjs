// Plans and runs opening beside the list on `#plan`, on a private gateway with seeded plans and
// parked runs. At 1440x900: list and board side by side, one-press plan switching, Close, Escape and
// Open full, and a parked run beside the queue and beside a board. At 390x844: the detail alone with
// "Back to list", which keeps the list's scroll. Fails on overflow or any console error.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-plan-split-panel.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT = 'demo-app-farm';
const PLANS = 40;
const planId = (index) => `wg_plan_${String(index).padStart(2, '0')}`;

/** Runs in its own process, in the gateway's environment, before the gateway boots. */
async function seed(resultFile) {
  const { createRun, getRun, persistRunNow, updateRun } =
    await import('../../../services/gateway/src/runs/store.ts');
  const run = async (ticketOrPr, summary) => {
    const { id } = createRun({ flowType: 'dev', project: PROJECT, ticketOrPr });
    updateRun(id, {
      status: 'monitoring',
      summary,
      prNumber: 14,
      detachedCiWatch: true,
      workGraphId: planId(1),
    });
    await persistRunNow(getRun(id), 'plan split proof seed');
    return id;
  };
  const parked = await run('APP-14', 'Add the export endpoint');
  const other = await run('APP-15', 'Show exports in Settings');
  // Only a backlog step carries its run into the step's details.
  const { createBacklogItem, flushBacklogForTests } =
    await import('../../../services/gateway/src/backlog/store.ts');
  const { item } = await createBacklogItem(
    {
      project: PROJECT,
      title: 'Add the export endpoint',
      sourceKind: 'manual',
      flowType: 'dev',
    },
    { kind: 'principal', principalId: 'test-automation' },
  );
  await flushBacklogForTests();
  const runStep = {
    kind: 'backlog',
    backlogItemId: item.id,
    reference: undefined,
    status: 'running',
    latestRunId: parked,
  };
  const graphs = process.env.FARMSLOT_WORK_GRAPH_DIR;
  mkdirSync(graphs, { recursive: true });
  for (let index = 1; index <= PLANS; index += 1) {
    const id = planId(index);
    const at = new Date(Date.UTC(2026, 10, 1) - index * 3_600_000).toISOString();
    const step = (name, title, extra = {}) => ({
      id: name,
      graphId: id,
      kind: 'reference',
      status: 'waiting',
      waitingOn: [],
      updatedAt: at,
      reference: { kind: 'github-pr', ref: `acme/app#${index}`, title, status: 'pending' },
      ...extra,
    });
    const snapshot = {
      graph: {
        id,
        version: 1,
        project: PROJECT,
        title: `Release plan ${index}`,
        source: { kind: 'manual' },
        status: 'active',
        defaultFailurePolicy: 'isolate',
        scheduler: {},
        createdAt: at,
        updatedAt: at,
      },
      nodes: [
        step('api', 'Add the export endpoint', index === 1 ? runStep : {}),
        step('ui', 'Show exports in Settings'),
      ],
      edges: [],
      gates: [],
      ledger: [],
      originator: { kind: 'principal', principalId: 'test-automation' },
    };
    writeFileSync(path.join(graphs, `${id}.json`), JSON.stringify(snapshot));
  }
  writeFileSync(resultFile, JSON.stringify({ parked, other }));
}

const STATE = `
  const box=e=>{const b=e?.getBoundingClientRect();return b&&b.width>0?[b.left,b.right,b.top,b.bottom].map(Math.round):null;};
  const layout=n=>all.find(e=>e.dataset?.testid===n);
  const slots=n=>[...(layout(n)?.children??[])].map(box);
  const list=all.find(e=>e.tagName==='WORK-GRAPH-PANEL')?.shadowRoot.querySelector('.work-inventory-scroll');
  const plan=all.find(e=>e.tagName==='EXECUTION-PLAN-PANEL');
  const run=all.find(e=>e.tagName==='RUN-DETAIL'&&shown(e));
  return {board:layout('work-graph-layout')?.dataset.layout??'',boardSlots:slots('work-graph-layout'),
    run:layout('plan-run-layout')?.dataset.layout??'',runSlots:slots('plan-run-layout'),
    runId:run?.runId??'',runLoaded:Boolean(run?.run),
    title:text(all.find(e=>e.localName==='div'&&e.className==='title'&&e.closest('.graph-head'))),
    selected:all.filter(e=>e.getAttribute('aria-selected')==='true'&&e.dataset.rowId).map(e=>e.dataset.rowId),
    listScroll:list?.scrollTop??-1,pressedAt:window.__pressedAt??-1,listRoom:list?list.scrollHeight-list.clientHeight:0,
    pageScroll:plan?.scrollTop??-1,close:text(id('work-graph-close-board')??id('plan-run-close')),
    full:text(id('work-graph-full-board')),
    focus:(()=>{let f=document.activeElement;while(f?.shadowRoot?.activeElement)f=f.shadowRoot.activeElement;return f?.dataset?.rowId??'';})(),
    inside:all.filter(e=>shown(e)&&['EXECUTION-PLAN-PANEL','WORK-GRAPH-PANEL','RUN-DETAIL'].includes(e.tagName)
      &&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.tagName)};`;
const PANEL_LIST = `(()=>{const walk=r=>{for(const e of r.querySelectorAll('*')){
  if(e.tagName==='WORK-GRAPH-PANEL')return e.shadowRoot.querySelector('.work-inventory-scroll');
  const found=e.shadowRoot&&walk(e.shadowRoot);if(found)return found;}return null;};return walk(document);})()`;
const rowOf = (index) => `id('work-graph-row-${planId(index)}')`;

/** Both sides are on screen, next to each other. */
function sideBySide([list, detail], width) {
  assert.ok(list && detail, 'both sides are shown');
  assert.ok(list[1] <= detail[0], `the list ends before the detail: ${list} ${detail}`);
  assert.ok(detail[1] <= width, `the detail ends inside the window: ${detail}`);
  assert.ok(detail[2] < 900 && detail[3] > 0, `the detail is in view: ${detail}`);
}

async function main() {
  const { env, log, open, reload, resize, runProof, temporary } =
    await import('./lib/sessions-proof-stack.mjs');
  const farm = path.join(temporary, 'farm');
  for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
    mkdirSync(path.dirname(path.join(farm, marker)), { recursive: true });
    writeFileSync(path.join(farm, marker), marker.endsWith('.json') ? '{}' : '');
  }
  const project = path.join(farm, 'projects', PROJECT);
  mkdirSync(project, { recursive: true });
  writeFileSync(
    path.join(project, 'project.json'),
    JSON.stringify({
      name: PROJECT,
      default_branch: 'main',
      repo_url: 'https://github.com/acme/app',
    }),
  );
  Object.assign(env, {
    FARMSLOT_ROOT: farm,
    FARMSLOT_PROJECTS_DIR: path.dirname(project),
    FARMSLOT_WORK_GRAPH_DIR: path.join(farm, '.work-graphs'),
    FARMSLOT_BACKLOG_FILE: path.join(farm, '.backlog.json'),
    XDG_STATE_HOME: path.join(temporary, 'state'),
  });

  async function prove({ page, drive, runs }) {
    const press = (key) =>
      ['keyDown', 'keyUp'].reduce(
        (sent, type) =>
          sent.then(() =>
            page.session.call('Input.dispatchKeyEvent', {
              type,
              key,
              code: key,
              windowsVirtualKeyCode: 27,
            }),
          ),
        Promise.resolve(),
      );
    /** Scrolls the list with the wheel, as a person would. */
    const wheel = async (deltaY) => {
      const [x, , y] = (await drive.state()).boardSlots[0];
      await page.session.call('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: x + 60,
        y: Math.max(y, 0) + 200,
        deltaX: 0,
        deltaY,
      });
      let last = -1;
      return (
        await drive.reach((s) => {
          const settled = s.listScroll > 0 && s.listScroll === last;
          last = s.listScroll;
          return settled;
        }, 'the list scrolled')
      ).listScroll;
    };
    // Where the list stood at each press: bringing a row to the pointer may scroll it beforehand.
    const watchPresses = () =>
      drive.read(`window.addEventListener('pointerdown',()=>{
        const panel=${PANEL_LIST};
        if(panel)window.__pressedAt=panel.scrollTop;},true);return true;`);
    const measured = {};

    await resize(page, 1440, 900, false);
    await open({ page }, '#plan?view=list');
    await drive.reach((s) => s.board === 'list-only' && s.listRoom > 0, 'the plan list alone');
    await watchPresses();
    await drive.click(rowOf(1));
    let seen = await drive.reach(
      (s) => s.board === 'split' && s.title === 'Release plan 1',
      'a plan opens beside the list',
    );
    sideBySide(seen.boardSlots, 1440);
    assert.equal(seen.close, '× Close details');
    assert.deepEqual(seen.selected, [planId(1)]);
    measured.boardSplit = seen.boardSlots;
    await drive.shot('1440-plan-board-split');

    const scrolled = await wheel(500);
    await drive.click(rowOf(20));
    seen = await drive.reach((s) => s.title === 'Release plan 20', 'one press switches the plan');
    assert.equal(seen.board, 'split');
    await drive.click(rowOf(21));
    seen = await drive.reach((s) => s.title === 'Release plan 21', 'and the next one');
    measured.switch = { scrolled, pressedAt: seen.pressedAt, after: seen.listScroll };
    assert.ok(seen.pressedAt > 0, 'the list was scrolled at the press');
    assert.equal(seen.listScroll, seen.pressedAt, 'switching plans never moves the list');
    log('switching plans', JSON.stringify(measured.switch));
    await drive.shot('1440-plan-board-switched');

    await drive.click("id('work-graph-full-board')");
    seen = await drive.reach((s) => s.board === 'detail-only', 'Open full takes the width');
    assert.match(seen.hash, /layout=full/);
    assert.equal(seen.full, 'Show list');
    await drive.shot('1440-plan-board-full');
    await reload({ page });
    await drive.reach(
      (s) => s.board === 'detail-only' && s.title === 'Release plan 21',
      'a reload keeps the full board',
    );
    await press('Escape');
    seen = await drive.reach((s) => s.board === 'split', 'Escape returns to the split');
    assert.doesNotMatch(seen.hash, /layout=/);
    await press('Escape');
    seen = await drive.reach((s) => s.board === 'list-only', 'Escape closes the board');
    assert.match(seen.hash, /view=list/);
    assert.equal(seen.focus, planId(21), 'focus returns to the row');
    await drive.click(rowOf(21));
    await drive.reach((s) => s.board === 'split', 'the plan reopens');
    await drive.click("id('work-graph-close-board')");
    await drive.reach((s) => s.board === 'list-only', 'Close closes the board');

    await open({ page }, `#plan?graph=${planId(1)}`);
    const pill = `id('swimlanes-parked-item-${runs.parked}')`;
    await drive.click(pill);
    seen = await drive.reach(
      (s) => s.run === 'split' && s.runLoaded,
      'a parked run beside a board',
    );
    sideBySide(seen.runSlots, 1440);
    assert.match(seen.hash, /^#plan\?/);
    assert.equal(seen.board, 'detail-only', 'the board stays, without the list');
    await drive.shot('1440-board-run-split');
    await press('Escape');
    seen = await drive.reach((s) => s.run === 'list-only', 'Escape closes the run');
    assert.equal(seen.board, 'split', 'and leaves the board open beside its list');
    await open({ page }, `#plan?graph=${planId(1)}&node=api`);
    await drive.click("named('A','Open run')");
    seen = await drive.reach((s) => s.run === 'split' && s.runLoaded, "a step's run link");
    assert.equal(seen.runId, runs.parked);
    assert.match(seen.hash, /^#plan\?.*node=api/);

    await open({ page }, '#plan?tab=queue');
    const lane = (id) =>
      `id('plan-parked-run-${id}')&&[...id('plan-parked-run-${id}').querySelectorAll('button')].find(b=>text(b)==='Open')`;
    await drive.click(lane(runs.parked));
    seen = await drive.reach(
      (s) => s.run === 'split' && s.runId === runs.parked && s.runLoaded,
      'a parked run beside the queue',
    );
    sideBySide(seen.runSlots, 1440);
    assert.match(seen.hash, /^#plan\?.*tab=queue/);
    assert.equal(seen.close, '× Close details');
    measured.runSplit = seen.runSlots;
    await drive.shot('1440-queue-run-split');
    await drive.click(lane(runs.other));
    await drive.reach((s) => s.runId === runs.other && s.runLoaded, 'one press switches the run');
    await drive.click("id('plan-run-close')");
    await drive.reach((s) => s.run === 'list-only' && !s.hash.includes('run='), 'Close closes it');
    await drive.click(lane(runs.parked));
    await drive.reach((s) => s.run === 'split' && s.runLoaded, 'the run reopens');
    await reload({ page });
    await drive.reach((s) => s.run === 'split' && s.runLoaded, 'a reload keeps the run open');
    await drive.click("id('plan-run-open-full')");
    seen = await drive.reach((s) => s.hash.startsWith('#run/'), 'Open full is the run page');
    assert.ok(seen.hash.startsWith(`#run/${runs.parked}`));
    assert.doesNotMatch(seen.hash, /tab=|[?&]run=/);

    await resize(page, 390, 844, true);
    await open({ page }, '#plan?view=list');
    await drive.reach((s) => s.board === 'list-only' && s.listRoom > 0, 'the narrow list');
    await watchPresses();
    await wheel(400);
    await drive.shot('390-plan-list');
    await drive.click(rowOf(16));
    seen = await drive.reach(
      (s) => s.board === 'detail-only' && s.title === 'Release plan 16',
      'the board alone',
    );
    assert.equal(seen.close, '← Back to list');
    assert.equal(seen.full, '', 'nothing to expand');
    const { pressedAt } = seen;
    await drive.shot('390-plan-board');
    await drive.click("id('work-graph-close-board')");
    seen = await drive.reach((s) => s.board === 'list-only', 'back on the list');
    measured.narrow = { pressedAt, after: seen.listScroll };
    assert.ok(pressedAt > 0, 'the list was scrolled');
    assert.equal(seen.listScroll, pressedAt, 'Back to list keeps the scroll');

    await open({ page }, '#plan?tab=queue');
    await drive.click(lane(runs.parked));
    seen = await drive.reach((s) => s.run === 'detail-only' && s.runLoaded, 'the run alone');
    assert.equal(seen.close, '← Back to list');
    await drive.shot('390-queue-run');
    await drive.click("id('plan-run-close')");
    await drive.reach((s) => s.run === 'list-only', 'back on the queue');
    return measured;
  }

  await runProof(fileURLToPath(import.meta.url), STATE, prove);
}

if (process.argv[2]) {
  await seed(process.argv[2]);
  process.exit(0);
}
await main();
