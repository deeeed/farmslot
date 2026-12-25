// The Work Inspector of a chat without a slot, end to end on the built bundle: a private gateway, a
// configured project, and a chat in a git worktree outside the pool whose unit is written by real
// `farmslot work` calls. Proves that the chat gets its project from the remote, that Git & PRs opens
// the diff of a file, the files and a prefilled Dispatch for that project and PR, that a chat in the
// folder of a slot opens that slot, and that attached Drops stand apart from the checks of the node:
// on Proofs before and after a proof, and under the one PR they name. Checks text contrast,
// overflow and console errors at 1440 and 390, under a dark and a light system preference.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-work-inspector-links.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { chat, sessionRoot } from './lib/observable-work-history-proof.mjs';
import {
  env,
  log,
  open,
  resize,
  runProof,
  source,
  temporary,
  until,
  url,
} from './lib/sessions-proof-stack.mjs';

const PROJECT = 'demo-app-farm';
const SLOT = { id: 'demo-app-1', enabled: true, mode: 'manual', session: 'demo-app-1' };
const slotRepo = path.join(temporary, 'demo-app-1');
env.XDG_STATE_HOME = path.join(temporary, 'state');
env.FARMSLOT_PROJECTS_DIR = path.join(temporary, 'projects');
delete env.OBSERVABLE_WORK_ROOT;
mkdirSync(path.join(env.FARMSLOT_PROJECTS_DIR, PROJECT), { recursive: true });
writeFileSync(
  path.join(env.FARMSLOT_PROJECTS_DIR, PROJECT, 'project.json'),
  JSON.stringify({
    name: PROJECT,
    default_branch: 'main',
    repo_url: 'https://github.com/acme/app',
  }),
);

/** The lowest contrast of any words in the open drawer, measured on what is painted behind them. */
const CONTRAST = `
  const canvas=new OffscreenCanvas(1,1).getContext('2d',{willReadFrequently:true});
  const over=(below,color)=>{canvas.fillStyle='rgb('+below.join()+')';canvas.fillRect(0,0,1,1);
    canvas.fillStyle=color;canvas.fillRect(0,0,1,1);return [...canvas.getImageData(0,0,1,1).data].slice(0,3);};
  const lum=c=>{const [r,g,b]=c.map(v=>(v/=255)<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
    return 0.2126*r+0.7152*g+0.0722*b;};
  const ratio=(a,b)=>{const [x,y]=[lum(a),lum(b)].sort((p,q)=>q-p);return (x+0.05)/(y+0.05);};
  const behind=e=>{const layers=[];for(let n=e;n;n=n.parentElement??n.getRootNode().host)
    layers.push(getComputedStyle(n).backgroundColor);return layers.reverse().reduce(over,[0,0,0]);};
  const words=[...(id('work-inspector')?.shadowRoot.querySelectorAll('*')??[])].filter(e=>
    !e.closest('style')&&shown(e)&&[...e.childNodes].some(n=>n.nodeType===3&&n.data.trim()));
  const measured=words.map(e=>{const b=behind(e);
    return [ratio(over(b,getComputedStyle(e).color),b),e.localName+':'+text(e).slice(0,40)];}).sort(([a],[b])=>a-b);`;

const STATE = `const panel=id('work-inspector');const one=n=>text(id(n));
  return {inspector:Boolean(panel),proof:one('work-inspector-proof'),
    workspace:one('work-workspace'),project:one('work-project'),slot:one('work-open-slot'),
    dirty:one('work-dirty'),filter:one('diff-hide-tests'),
    prs:ids('work-pr').map(e=>({name:text(e.querySelector('a')),proof:text(e.querySelector('[data-testid=work-pr-proof]')),
      drops:text(e.querySelector('[data-testid=work-pr-drop-count]')),
      links:[...e.querySelectorAll('.evidence a')].map(text)})),
    ticket:all.some(e=>e.tagName==='INPUT'&&shown(e)&&e.value==='acme/app#7'),target:one('dispatch-resolved-slot'),
    node:one('work-no-proof')+one('work-proof-binding')+one('work-node-checks'),drops:one('work-drops'),
    files:one('workspace-changes-tree')+one('workspace-changes-controls'),
    body:document.body.innerText,all:all.filter(shown).map(e=>e.shadowRoot?'':[...e.childNodes].filter(n=>n.nodeType===3).map(n=>n.data).join('')).join(' ').replace(/\\s+/g,' ')};`;

const git = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=p', '-c', 'user.email=p@example.org', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe' },
  ).toString();

/** A checkout of acme/app, and a worktree of it on a branch with one commit. */
function seedRepository() {
  mkdirSync(slotRepo, { recursive: true });
  git(slotRepo, 'init', '-q', '-b', 'main');
  git(slotRepo, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  writeFileSync(path.join(slotRepo, 'redirect.ts'), 'export const path = "/old";\n');
  mkdirSync(path.join(slotRepo, 'web'));
  writeFileSync(path.join(slotRepo, 'web', 'page.ts'), 'export const page = "first";\n');
  git(slotRepo, 'add', '.');
  git(slotRepo, 'commit', '-qm', 'first');
  const lane = path.join(temporary, 'redirect-lane');
  git(slotRepo, 'worktree', 'add', '-q', '-b', 'fix/redirect', lane);
  writeFileSync(path.join(lane, 'notes.md'), '# Notes\n');
  git(lane, 'add', '.');
  git(lane, 'commit', '-qm', 'notes');
  return lane;
}

const farmslotIn =
  (cwd, session) =>
  async (...args) => {
    const tsx = fileURLToPath(import.meta.resolve('tsx'));
    const cli = path.join(source, 'packages/cli/bin/farmslot.mjs');
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', tsx, cli, '--url', url, '--json', ...args],
      { cwd, env: { ...env, OBSERVABLE_WORK_ROOT: sessionRoot(session) } },
    );
    return JSON.parse(stdout).data.snapshot;
  };

async function prove({ call, create, page, drive }) {
  const lane = seedRepository();
  const start = async (cwd, name) => {
    // Refused until the native host is up, which takes a while on a loaded machine.
    const { session } = await until(() => create({ cwd, name }), name, 90_000);
    const farmslot = farmslotIn(cwd, session);
    let unit = await farmslot('work', 'init', '--title', name, '--step', 'Fix it');
    const work = async (verb, ...args) => {
      unit = await farmslot('work', verb, unit.id, '--if-seq', String(unit.seq), ...args);
    };
    return { session, work };
  };
  const { session, work } = await start(lane, 'Fix the redirect');
  const below = await start(path.join(lane, 'web'), 'Chat in a subfolder');
  const inSlot = await start(slotRepo, 'Chat in a slot');
  const ref = { sessionId: session.id, executionNodeId: 'local' };

  const listed = async ({ id }) =>
    (await call('native.session.list', {})).sessions.find((row) => row.id === id)?.project;
  const project = { id: PROJECT, label: 'demo-app', repo: 'acme/app' };
  assert.deepEqual(await until(() => listed(session), 'project from the remote'), project);
  assert.deepEqual(await listed(inSlot.session), { ...project, slotId: SLOT.id });
  log('projects', 'by remote for the worktree, by folder for the slot');

  // Without a PR no flow takes the branch, so the free slot of the project itself opens.
  await resize(page, 1440, 900, false);
  await open({ page }, `${chat(session)}&workPanel=git`);
  const branchOnly = await drive.reach((s) => s.slot && s.workspace.includes('is free'), 'a slot');
  assert.match(branchOnly.workspace, /Slot demo-app-1 is free\. Check out fix\/redirect there/);
  await drive.shot('1440-branch-without-pr');
  await drive.click("id('work-open-slot')");
  await drive.reach((s) => s.hash.startsWith(`#slot/${SLOT.id}`), 'the free slot');

  const pr = (repo, number) => ({
    host: 'github.com',
    repo,
    number,
    url: `https://github.com/${repo}/pull/${number}`,
  });
  await call('native.session.links.update', {
    ...ref,
    add: { prs: [{ ...pr('acme/app', 7), branch: 'fix/redirect' }, pr('acme/docs', 3)] },
  });
  for (const label of ['acme/app#7 before and after', 'acme/app#7 phone', 'Release notes'])
    await call('drop.push', { text: `Proof: ${label}`, label, nativeSession: ref });

  const checked = [];
  const shot = async (name) => {
    await drive.shot(name);
    const { count, lowest } = await drive.read(
      `${CONTRAST}return {count:measured.length,lowest:measured[0]};`,
    );
    assert.ok(count > 10, `${name}: words were measured`);
    assert.ok(lowest[0] >= 4.5, `${name}: contrast ${lowest}`);
    checked.push({ name, count, lowest });
  };
  const panel = (tab, at = session) => open({ page }, `${chat(at)}&workPanel=${tab}`);
  const theme = (value) =>
    page.session.call('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value }],
    });

  await panel('proofs');
  const unproved = await drive.reach((s) => s.drops.includes('before and after'), 'Drops listed');
  assert.match(unproved.drops, /Attached Drops \(3\).*The node did not check them/);
  assert.match(unproved.node, /Nothing checked by the node yet/);
  assert.equal(unproved.proof, '', 'Drops never read as a verdict');
  await shot('1440-proofs-drops-only');

  await work('prove', '--', process.execPath, '-e', 'console.log("redirect ok")');
  const head = git(lane, 'rev-parse', '--short=7', 'HEAD').trim();
  const verdict = `Verified @ ${head}`;
  const both = await drive.reach((s) => s.proof === verdict && s.drops, 'proof beside Drops');
  assert.doesNotMatch(both.node, /before and after/);
  assert.doesNotMatch(both.drops, /Verified/);
  writeFileSync(path.join(lane, 'redirect.ts'), 'export const path = "/new-login";\n');
  await work('put', '--note', 'One more edit');

  // An open tab follows the unit: the next write brings the new file without a reload.
  await panel('git');
  await drive.reach((s) => s.dirty.includes('redirect.ts'), 'the edit');
  writeFileSync(path.join(lane, 'later.md'), 'later\n');
  writeFileSync(path.join(lane, 'redirect.test.ts'), 'test\n');
  await work('put', '--note', 'Another file');
  await drive.reach((s) => s.dirty.includes('later.md'), 'an open tab follows the unit');

  for (const [width, height, mobile] of [
    [1440, 900, false],
    [390, 844, true],
  ])
    for (const scheme of ['dark', 'light']) {
      await resize(page, width, height, mobile);
      await theme(scheme);
      await panel('proofs');
      await drive.reach((s) => s.proof === verdict && s.drops.includes('phone'), 'Proofs');
      await drive.click("id('work-drops')?.querySelector('h3')");
      await shot(`${width}-${scheme}-proofs`);
      await panel('git');
      const { prs, ...seen } = await drive.reach(
        (s) =>
          s.project &&
          s.filter &&
          s.dirty.includes('later.md') &&
          s.prs[0]?.proof &&
          s.prs[0].links.length === 2,
        'Git & PRs',
      );
      assert.equal(seen.project, 'Project demo-app');
      assert.equal(seen.slot, 'Open in project slot');
      assert.match(seen.workspace, /Dispatch opens with acme\/app#7\. Nothing starts/);
      assert.match(seen.dirty, /redirect\.ts/);
      assert.deepEqual(
        prs.map(({ name, proof, drops }) => [name.includes('#') && proof, drops]),
        [
          [verdict, '2 drops'],
          ['', ''],
        ],
        'evidence stands only under the PR it is about',
      );
      await shot(`${width}-${scheme}-git`);
      await drive.read("id('work-links').scrollIntoView({block:'end'})");
      await shot(`${width}-${scheme}-prs`);
    }

  // Every way out of the tab, by a real press.
  await resize(page, 1440, 900, false);
  await theme('dark');
  await panel('git');
  await drive.click("id('work-pr-proof')");
  await drive.reach((s) => s.hash.includes('workPanel=proofs'), 'a PR leads to its proof');
  await panel('git');
  const hideTests = "id('work-git')?.querySelector('[data-testid=diff-hide-tests]')";
  await drive.click(hideTests);
  await drive.reach((s) => s.dirty && !s.dirty.includes('redirect.test.ts'), 'tests are hidden');
  await drive.click(hideTests);
  await drive.reach((s) => s.dirty.includes('redirect.test.ts'), 'and back');
  await drive.click("[...id('work-dirty').querySelectorAll('a')].find(e=>text(e)==='redirect.ts')");
  await drive.reach(
    (s) => !s.inspector && /nativeFile=redirect\.ts/.test(s.hash) && s.all.includes('new-login'),
    'a changed file opens its diff',
  );
  await drive.shot('1440-diff');
  await panel('git');
  await drive.click("id('work-open-changes')");
  await drive.reach((s) => !s.inspector && s.files && s.all.includes('redirect.ts'), 'changes');
  await panel('git');
  await drive.click("id('work-open-files')");
  await drive.reach((s) => !s.inspector && s.all.includes('notes.md'), 'files');
  await drive.shot('1440-files');

  await panel('git');
  await drive.click("id('work-open-slot')");
  await drive.reach(
    (s) => s.hash.startsWith('#dispatch') && s.ticket && s.target.startsWith(SLOT.id),
    "Dispatch holds the PR and the project's free slot",
  );
  await drive.shot('1440-dispatch');
  const { runs } = await call('run.list', { limit: 5 });
  assert.ok(!runs.some((run) => run.project === PROJECT), 'and nothing was started');

  // A chat below the top of its worktree: Git names files from the top, the workspace from there.
  writeFileSync(path.join(lane, 'web', 'page.ts'), 'export const page = "changed-page";\n');
  await panel('git', below.session);
  await drive.reach((s) => s.dirty.includes('page.ts') && !s.dirty.includes('web/'), 'own files');
  await drive.click("[...id('work-dirty').querySelectorAll('a')].find(e=>text(e)==='page.ts')");
  await drive.reach((s) => s.all.includes('changed-page'), 'its diff');

  await panel('git', inSlot.session);
  await drive.reach((s) => s.slot === `Open slot ${SLOT.id}`, 'a slot opens itself');
  await shot('1440-slot-session');
  await drive.click("id('work-open-slot')");
  await drive.reach((s) => s.hash.startsWith(`#slot/${SLOT.id}`), 'Slot View');
  return { checked };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
  slots: [{ ...SLOT, project: PROJECT, repo: slotRepo }],
});
