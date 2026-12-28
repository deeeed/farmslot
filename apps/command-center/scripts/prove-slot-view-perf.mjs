// Measures Slot View on a busy slot in real Chrome: switching slots, files and diffs, hovering the
// lists, typing and scrolling in Load Run and Slot History, and live changes of the slot's run.
// A private gateway, the built UI, real input. Live changes
// are tags set on the slot's run through the gateway, which publishes them as any other change.
// Run: yarn workspace @farmslot/command-center-ui build, then
//   FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-slot-view-perf.mjs
// SLOT_PERF_ONLY=switching,load,… runs parts, and layout checks that the dialogs stay readable; SLOT_PERF_PROFILE=1 adds the functions that cost most.
// SLOT_PERF_DIST measures another build of the UI; WORKBENCH_PROOF_OUTPUT keeps results.json.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { keyboard } from './lib/proof-keyboard.mjs';
import {
  env,
  fixture,
  inPage,
  log,
  open,
  output,
  resize,
  runProof,
  temporary,
  tmux,
  until,
} from './lib/sessions-proof-stack.mjs';
import { checkDialog, checkTimeZone } from './lib/slot-dialog-checks.mjs';
import { STATE } from './lib/slot-ide-proof.mjs';
import { PROBE, summarize, TRACE_CATEGORIES, tracedTimes } from './lib/slot-perf-metrics.mjs';
import { testid } from './lib/slot-workbench-page.mjs';

/** The busy slot, and the one the page switches to and from. */
const SLOTS = ['wb-chat', 'wb-tmux'];
const WARM = 7;
const farm = path.join(temporary, 'farm');
env.FARMSLOT_ROOT = farm;
env.FARMSLOT_PROJECTS_DIR = path.join(farm, 'projects');
env.WORKBENCH_PROOF_MACHINE = hostname();
env.WORKBENCH_PROOF_SLOTS = SLOTS.join();
env.WORKBENCH_PROOF_RUNNER = path.join(fixture.cwd, 'codex');
const put = (file, text) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json'])
  put(path.join(farm, marker), '');
put(
  path.join(farm, 'projects/workbench-proof/project.json'),
  JSON.stringify({
    name: 'workbench-proof',
    default_branch: 'main',
    runtime_dir: '.task',
    task_dir: '.task',
    hooks: {},
  }),
);

let ctx;
const evaluate = (body) => ctx.page.evaluate(body);
const view = `document.querySelector('slot-view')`;
const modal = (tag) => `${view}.querySelector('${tag}').shadowRoot`;

/** The wall time from `input` until `check` holds in the page. */
async function timed(check, input) {
  const wall = evaluate(`window.__perf.when(()=>Boolean(${check}))`);
  await input();
  return wall;
}

async function counters() {
  const { metrics } = await ctx.page.session.call('Performance.getMetrics');
  const metric = Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
  const { renders, styles, sent } = await evaluate('window.__perf');
  const total = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);
  return {
    recalcCount: metric.RecalcStyleCount,
    layoutCount: metric.LayoutCount,
    styleMutations: styles,
    renders: total(renders),
    slotViewRenders: renders['slot-view'] ?? 0,
    rpcs: total(sent),
    byTag: renders,
    byMethod: sent,
  };
}

const lessBefore = (after, before) =>
  Object.fromEntries(
    Object.entries(after)
      .map(([key, value]) => [key, value - (before[key] ?? 0)])
      .filter(([, v]) => v),
  );

/** One iteration: what `run` cost, with the work it leaves for right after. */
async function sample(run) {
  const { session } = ctx.page;
  const events = [];
  const stop = session.on('Tracing.dataCollected', ({ value }) => events.push(...value));
  let complete;
  const done = new Promise((resolve) => (complete = resolve));
  const stopDone = session.on('Tracing.tracingComplete', () => complete());
  await session.call('Tracing.start', {
    transferMode: 'ReportEvents',
    traceConfig: { includedCategories: TRACE_CATEGORIES },
  });
  const before = await counters();
  const wall = await run();
  await delay(250);
  const after = await counters();
  await session.call('Tracing.end');
  await done;
  stop();
  stopDone();
  const { byTag, byMethod, ...cost } = after;
  const result = { wall };
  for (const key of Object.keys(cost)) result[key] = after[key] - before[key];
  Object.assign(result, tracedTimes(events));
  result.nodes = await evaluate(
    `(()=>{const count=(r)=>[...r.querySelectorAll('*')].reduce((n,e)=>n+1+(e.shadowRoot?count(e.shadowRoot):0),0);return count(document);})()`,
  );
  return {
    ...result,
    byTag: lessBefore(byTag, before.byTag),
    byMethod: lessBefore(byMethod, before.byMethod),
  };
}

/** Self time by function over every round, for a build that keeps its names. */
async function profiled(name, run) {
  if (!process.env.SLOT_PERF_PROFILE) return run();
  const { session } = ctx.page;
  await session.call('Profiler.enable');
  await session.call('Profiler.start');
  const result = await run();
  const { profile } = await session.call('Profiler.stop');
  const label = ({ functionName, lineNumber }) => `${functionName || '(anonymous)'}:${lineNumber}`;
  const names = new Map(profile.nodes.map(({ id, callFrame }) => [id, label(callFrame)]));
  // A browser function, which has no line, is named with what calls it.
  const callers = new Map(
    profile.nodes.flatMap(({ id, children = [] }) => children.map((child) => [child, id])),
  );
  const self = {};
  profile.samples.forEach((id, index) => {
    let key = names.get(id);
    for (let at = id; names.get(at)?.endsWith(':-1') && callers.has(at); ) {
      at = callers.get(at);
      key = `${names.get(at)} > ${key}`;
    }
    self[key] = (self[key] ?? 0) + profile.timeDeltas[index] / 1000;
  });
  const top = Object.entries(self)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 30);
  writeFileSync(
    path.join(output, `profile-${name.replace(/\W+/g, '-')}.json`),
    JSON.stringify(top),
  );
  return result;
}

const results = {};
const scenario = (name, run, reset) => profiled(name, () => measure(name, run, reset));

async function measure(name, run, reset) {
  const samples = [];
  for (let index = 0; index <= WARM; index += 1) {
    const measured = await sample(() => run(index));
    // The first one compiles and fills caches.
    if (index > 0) samples.push(measured);
    await reset?.(index);
  }
  await ctx.page.session.call('HeapProfiler.collectGarbage');
  const { usedSize } = await ctx.page.session.call('Runtime.getHeapUsage');
  results[name] = { ...summarize(samples), heapMB: usedSize / 1e6 };
  const { wall, scripting, recalcStyle, layout, paint, renders, rpcs } = results[name];
  const both = (metric) => `${metric.median.toFixed(1)}/${metric.p95.toFixed(1)}`;
  log(
    name,
    `wall ${both(wall)} script ${both(scripting)} style ${both(recalcStyle)} layout ${both(layout)} paint ${both(paint)} renders ${both(renders)} rpc ${both(rpcs)}`,
  );
}

const go = (hash) => `location.hash=${JSON.stringify(hash)}`;
const SLOT_READY = `(()=>{const v=${view};return v?.slotId==='wb-chat'&&v._recoveryPhase==='live'&&v._branchDiffFiles.length>100&&v.querySelector('git-changes')?.shadowRoot.querySelectorAll('.file-row').length>150;})()`;
const OTHER_READY = `(()=>{const v=${view};return v?.slotId==='wb-tmux'&&v._recoveryPhase==='live'&&v._branchDiffFiles.length>0;})()`;

const rowsOf = `[...${view}.querySelector('git-changes').shadowRoot.querySelectorAll('.file-row')]`;
const centre = (element) =>
  evaluate(
    `(()=>{const b=${element}.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};})()`,
  );
const mouse = (type, at, extra = {}) =>
  ctx.page.session.call('Input.dispatchMouseEvent', { type, ...at, ...extra });
async function press(at) {
  await mouse('mousePressed', at, { button: 'left', clickCount: 1 });
  await mouse('mouseReleased', at, { button: 'left', clickCount: 1 });
}
const add = (total, wall) => total + wall;

async function switching() {
  await scenario(
    'slot switch',
    () => evaluate(`window.__perf.when(()=>${SLOT_READY},()=>{${go('#slot/wb-chat')}})`),
    () => evaluate(`window.__perf.when(()=>${OTHER_READY},()=>{${go('#slot/wb-tmux')}})`),
  );
  await evaluate(`window.__perf.when(()=>${SLOT_READY},()=>{${go('#slot/wb-chat')}})`);
  await delay(1000);
}

/** Eight changed files one after the other, each shown before the next click. */
async function files(name, offset) {
  await scenario(name, async (round) => {
    let wall = 0;
    for (let index = 0; index < 8; index += 1) {
      const row = `${rowsOf}[${offset + index + (round % 2) * 8}]`;
      const at = await centre(row);
      const label = await evaluate(`${row}.querySelector('.file-basename').textContent`);
      wall = add(
        wall,
        await timed(
          `(()=>{const v=${view};const name=${JSON.stringify(label)};return v._activeFile.includes(name)&&${row}.classList.contains('selected')&&[...v.querySelectorAll('.sv-ide-pane [data-tab]')].some((b)=>b.dataset.tab.includes(name)&&b.querySelector('diff-review,code-viewer'));})()`,
          () => press(at),
        ),
      );
    }
    return wall;
  });
}

/** Eight files of the tree, in the source editor. */
async function treeFiles() {
  await ctx.drive.click(testid('slot-activity-files'));
  const tree = `${view}.querySelector('file-tree').shadowRoot`;
  // The file on screen can have opened its folders already; a click on an open one closes it.
  for (const path of ['packages', 'packages/part-0', 'packages/part-0/src']) {
    const row = `${tree}.querySelector('[data-path="${path}"]')`;
    await until(() => evaluate(`Boolean(${row})`), path);
    if (!(await evaluate(`${tree}.host.expandedPaths.has('${path}')`)))
      await press(await centre(row));
  }
  const listed = `[...${tree}.querySelectorAll('[data-path^="packages/part-0/src/"]')]`;
  await until(() => evaluate(`${listed}.length>=16`), 'the files of a folder');
  await scenario('8 source files', async (round) => {
    let wall = 0;
    for (let index = 0; index < 8; index += 1) {
      const row = `${listed}[${index + (round % 2) * 8}]`;
      const at = await centre(row);
      const path = await evaluate(`${row}.dataset.path`);
      wall += await timed(
        `(()=>{const e=${view}.querySelector('code-viewer');return e?.filePath===${JSON.stringify(path)}&&e._editor?.getValue()===e.content&&e.querySelector('.view-line');})()`,
        () => press(at),
      );
    }
    return wall;
  });
  await ctx.drive.click(testid('slot-activity-changes'));
  await until(() => evaluate(SLOT_READY), 'the changed files');
}

/** The pointer over twenty rows one after the other, until the last one shows it. */
async function hovering() {
  await scenario(
    'hover 20 changed files',
    async () => {
      const rows = await evaluate(
        `${rowsOf}.slice(0,20).map((r)=>{const b=r.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};})`,
      );
      return timed(`${rowsOf}[19].matches(':hover')`, async () => {
        for (const at of rows) await mouse('mouseMoved', at);
      });
    },
    async () => {
      await mouse('mouseMoved', { x: 2, y: 2 });
      await until(() => evaluate(`!${rowsOf}.some((r)=>r.matches(':hover'))`), 'no row hovered');
    },
  );
}

/** From the chat to the slot's terminal and back, each shown before the next click. */
async function terminalTabs() {
  const shown = (selector) =>
    `[...${view}.querySelectorAll('${selector}')].some((e)=>e.offsetWidth>0`;
  const click = async (tool, check) => {
    const at = await centre(`${view}.querySelector('[data-testid=slot-panel-${tool}]')`);
    return timed(check, () => press(at));
  };
  // The chat and the terminal take turns only as tabs of one panel.
  await press(await centre(`${view}.querySelector('[data-testid=slot-panel-dock-bottom]')`));
  await scenario(
    'chat to terminal and back',
    async () =>
      (await click(
        'host-terminal',
        `${shown('[data-testid=slot-host-terminal]')}&&e._connected&&e._attachPhase==='live')`,
      )) +
      (await click(
        'session',
        `${shown('[data-testid=slot-session]')}&&e.shadowRoot.querySelector('native-session-view')?.session)`,
      )),
  );
}

/** The dialog asks for the newest 25 runs; the gateway's rows are repeated to 180. */
async function longHistory() {
  const { runs } = await ctx.call('run.slotHistory', { slotId: 'wb-chat', limit: 100 });
  const entries = Array.from({ length: 180 }, (_, index) => {
    const id = `${runs[index % runs.length].runId.slice(0, -4)}${String(index).padStart(4, '0')}`;
    const ticketOrPr = `PERF-${1000 + index}`;
    const branch = `feat/${ticketOrPr.toLowerCase()}`;
    return { ...runs[index % runs.length], runId: id, familyId: id, ticketOrPr, branch };
  });
  await evaluate(
    `void (${view}.querySelector('slot-history-modal').historyEntries=${JSON.stringify(entries)})`,
  );
}

/** Typing one letter at a time, clearing it, and a scroll through the whole list. */
async function runList(name, tag, property, rows) {
  const root = modal(tag);
  const count = `${root}.querySelectorAll('${rows}').length`;
  if (tag === 'slot-history-modal') await longHistory();
  await evaluate(`${view}.${property}=true`);
  await until(() => evaluate(`${count}>=175`), `${name} lists its runs`);
  await delay(500);
  const text = 'perf-1101';
  await scenario(
    `${name}: type a search`,
    async () => {
      await evaluate(`${root}.querySelector('.sm-search input').focus()`);
      let wall = 0;
      for (const [index, letter] of [...text].entries()) {
        const typed = text.slice(0, index + 1);
        wall = add(
          wall,
          await timed(
            `${root}.querySelector('.sm-search input').value===${JSON.stringify(typed)}&&${root}.host._toolbar.search===${JSON.stringify(typed)}&&!${root}.host.isUpdatePending`,
            () => ctx.keys.type(letter),
          ),
        );
      }
      assert.equal(await evaluate(count), 1, `${name} filters`);
      return wall;
    },
    async () => {
      await evaluate(`${root}.querySelector('.sm-clear').click()`);
      await until(() => evaluate(`${count}>=175`), `${name} lists them again`);
    },
  );
  await evaluate(`${root}.querySelector('.sm-search input').focus()`);
  await ctx.keys.type(text);
  await until(() => evaluate(`${count}===1`), 'filtered');
  await scenario(
    `${name}: clear a search`,
    async () => {
      const at = await centre(`${root}.querySelector('.sm-clear')`);
      return timed(`${count}>=175`, () => press(at));
    },
    async () => {
      await evaluate(`${root}.querySelector('.sm-search input').focus()`);
      await ctx.keys.type(text);
      await until(() => evaluate(`${count}===1`), 'filtered');
    },
  );
  await evaluate(`${root}.querySelector('.sm-clear').click()`);
  await until(() => evaluate(`${count}>=175`), `${name} lists them again`);
  await scenario(
    `${name}: scroll the list`,
    async () => {
      const at = await centre(`${root}.querySelector('.sm-body')`);
      const body = `${root}.querySelector('.sm-body')`;
      return timed(`${body}.scrollTop+${body}.clientHeight>=${body}.scrollHeight-2`, async () => {
        for (let index = 0; index < 20; index += 1)
          await mouse('mouseWheel', at, { deltaX: 0, deltaY: 1500 });
      });
    },
    () => evaluate(`${root}.querySelector('.sm-body').scrollTop=0`),
  );
  if (tag === 'slot-load-run-modal') await live(`${name}: 10 live run changes`);
  await evaluate(`${view}.${property}=false`);
  await delay(300);
}

/**
 * Ten changes of the slot's run, 100 ms apart: the gateway publishes each and the page rereads it.
 * A round ends when the page, and the dialog `tag`, hold the last change. Load Run gives no tag: its
 * list is reread every 30 s at most.
 */
async function live(name, tag) {
  await scenario(name, async (round) => {
    const started = performance.now();
    for (let index = 0; index < 10; index += 1) {
      const tags = [`round-${round}`, `tick-${index}`];
      await ctx.call('run.tags.set', { runId: ctx.runId, tags });
      await delay(100);
    }
    const { run } = await ctx.call('run.get', { runId: ctx.runId });
    await until(
      () => evaluate(`${view}._linkedRun.tags?.join()==='round-${round},tick-9'`),
      'the last change',
    );
    if (tag)
      await until(
        () =>
          evaluate(
            `${modal(tag)}.host._runs.find((r)=>(r.id??r.runId)==='${ctx.runId}')?.updatedAt==='${run.updatedAt}'`,
          ),
        `the last change in ${tag}`,
      );
    return performance.now() - started;
  });
}

/** Slot History as an operator opens it, on the gateway's own rows. */
async function liveHistory() {
  const history = modal('slot-history-modal');
  await evaluate(`void (${view}.querySelector('slot-history-modal').historyEntries=undefined)`);
  await ctx.drive.click(testid('slot-history'));
  await until(
    () => evaluate(`Boolean(${history}.querySelector('[data-run-id="${ctx.runId}"]'))`),
    'History',
  );
  await live('Slot History: 10 live run changes', 'slot-history-modal');
  await evaluate(`${history}.querySelector('.shm-close').click()`);
}

/** Both dialogs, scrolled, on a desktop and on a phone. */
async function layout() {
  results.layout = {};
  for (const [width, height, touch] of [
    [390, 844, true],
    [1440, 900, false],
  ]) {
    await resize(ctx.page, width, height, touch);
    await longHistory();
    for (const [tag, property] of [
      ['slot-load-run-modal', '_loadRunOpen'],
      ['slot-history-modal', '_historyOpen'],
    ]) {
      await evaluate(`${view}.${property}=true`);
      await until(() => evaluate(`${modal(tag)}.querySelectorAll('.sm-row').length>=175`), tag);
      await evaluate(`${modal(tag)}.querySelector('.sm-body').scrollTop=900`);
      await delay(500);
      await ctx.drive.shot(`${tag}-${width}`);
      const read = await checkDialog(evaluate, tag);
      if (tag === 'slot-load-run-modal') await checkTimeZone(ctx, evaluate, modal(tag));
      results.layout[`${tag} ${width}`] = read;
      log(`${tag} at ${width}`, JSON.stringify(read));
      await evaluate(`${view}.${property}=false`);
    }
  }
}

async function prove({ call, page, drive, runs }) {
  ctx = { page, drive, call, runId: runs['wb-chat'], keys: keyboard(page) };
  for (const slot of SLOTS) tmux('new-session', '-d', '-s', slot, 'exec sleep 600');
  await page.session.call('Performance.enable', { timeDomain: 'timeTicks' });
  await page.session.call('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
  await resize(page, 1440, 900, false);
  await open(ctx, '#slot/wb-chat');
  await until(() => evaluate(`Boolean(${view}?._slot)`), 'the slot');
  await drive.click(testid('slot-activity-changes'));
  await until(() => evaluate(SLOT_READY), 'the changed files');
  await drive.shot('changes');
  const only = process.env.SLOT_PERF_ONLY?.split(',');
  const parts = {
    switching,
    diffs: () => files('8 changed files', 2),
    tree: treeFiles,
    hovering,
    terminal: terminalTabs,
    live: () => live('10 live run changes'),
    load: () => runList('Load Run', 'slot-load-run-modal', '_loadRunOpen', '.slrm-row'),
    history: () => runList('Slot History', 'slot-history-modal', '_historyOpen', '.shm-row'),
    'live-history': liveHistory,
    layout,
  };
  for (const [name, part] of Object.entries(parts)) if (!only || only.includes(name)) await part();
  assert.equal(
    await page.evaluate(inPage('return document.documentElement.scrollWidth-innerWidth')),
    0,
    'no horizontal overflow',
  );
  return { warm: WARM, results };
}

await runProof('apps/command-center/scripts/slot-view-perf-fixture.mts', STATE, prove, {
  built: process.env.SLOT_PERF_DIST ?? true,
  slots: SLOTS.map((id) => ({
    id,
    enabled: true,
    session: id,
    project: 'workbench-proof',
    platform: 'ios',
    repo: path.join(temporary, id),
  })),
});
