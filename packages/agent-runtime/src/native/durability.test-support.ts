import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { type NativeSessionEvent } from '@farmslot/protocol';

import type { NativeSessionManager } from './manager.js';
import { gitEnvironment } from './workspace.js';

const fixture = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('fixture 1'); process.exit(0); }
const fs = require('node:fs');
const send = m => process.stdout.write(JSON.stringify(m)+'\\n');
let thread, turn, timer;
// quota.json scripts the account: the session's own, else the one beside this runner. The limit
// applies until limitedUntil, or while blocked; allowed overrides what the account answers, and
// a trap allows use until the next turn, which meets the limit again.
const quotaFile=['quota.json',require('node:path').join(__dirname,'quota.json')].find(f=>fs.existsSync(f));
const quota=()=>quotaFile&&JSON.parse(fs.readFileSync(quotaFile,'utf8'));
const limited=q=>!!q&&(q.blocked===true||Date.now()<(q.limitedUntil??0));
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if(m.method==='initialize') send({id:m.id,result:{}});
 if(m.method==='thread/start'||m.method==='thread/resume') {
  fs.writeFileSync('native-start.json',JSON.stringify({params:m.params,env:{probe:process.env.NATIVE_WORKER_PROBE,omc:process.env.DISABLE_OMC,omx:process.env.DISABLE_OMX}}),{mode:0o600});
  thread=m.params.threadId || 'thread-'+process.pid;
  send({id:m.id,result:{thread:{id:thread}}});
 }
 if(m.method==='account/read'&&quota()) send({id:m.id,result:{account:{type:'chatgpt',email:quota().email,planType:'pro'},requiresOpenaiAuth:true}});
 if(m.method==='account/rateLimits/read'&&quota()) {
  fs.appendFileSync(quotaFile+'.reads',JSON.stringify(m.params??{})+'\\n');
  const q=quota(),used=limited(q)?100:20;
  send({id:m.id,result:{rateLimits:{primary:{usedPercent:used,windowDurationMins:300,resetsAt:q.resetsAt},secondary:null},ordinaryUsageAllowed:q.allowed===undefined?!limited(q):q.allowed}});
 }
 if(m.method==='turn/start') {
  fs.writeFileSync('native-turn.json',JSON.stringify(m.params),{mode:0o600});
  const text=m.params.input[0].text; turn='turn-'+m.id;
  fs.appendFileSync('inputs',text+'\\n');
  if(text==='unknown') { process.exit(23); }
  send({id:m.id,result:{turn:{id:turn}}});
  send({method:'turn/started',params:{threadId:thread,turn:{id:turn}}});
  if(text==='approval') {send({id:7,method:'item/commandExecution/requestApproval',params:{threadId:thread,command:'fixture tool'}});return;}
  if(text==='self-resolved') {send({id:8,method:'item/commandExecution/requestApproval',params:{threadId:thread,command:'fixture tool'}});send({method:'serverRequest/resolved',params:{threadId:thread,requestId:8}});send({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'completed'}}});return;}
  const q=quota();
  if(q&&q.trap) fs.writeFileSync(quotaFile,JSON.stringify({...q,trap:false,blocked:true}));
  if(limited(quota())) {send({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'failed',error:{message:'fixture limit',codexErrorInfo:'usageLimitExceeded'}}}});return;}
  send({method:'item/started',params:{threadId:thread,item:{id:'tool',type:'commandExecution',command:'fixture tool'}}});
  if(text==='crash' && fs.existsSync('gate-crash-descendant')) while(!fs.existsSync('release-crash-descendant')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
  const child = require('node:child_process').spawn(process.execPath,['-e',"setInterval(()=>{},1000)",__filename],{stdio:'ignore',detached:true});
  fs.writeFileSync('descendant',String(child.pid));
  const complete=()=>{
   child.kill(); fs.appendFileSync('effects',text+'\\n');
   for(let i=0;i<300;i++) send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'text',delta:'x'}});
   send({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'completed'}}});
  };
  if(fs.existsSync('.manual-turns')) {
   const release='.release-'+turn;
   fs.writeFileSync('.turn-ready',release);
   timer=setInterval(()=>{
    if(!fs.existsSync(release))return;
    clearInterval(timer);fs.unlinkSync(release);fs.unlinkSync('.turn-ready');complete();
   },5);
  } else timer=setTimeout(()=>{complete();},600);
 }
 if(m.id===7 && !m.method){fs.appendFileSync('decisions',JSON.stringify(m.result)+'\\n');send({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'completed'}}});}
 if(m.method==='turn/steer'){fs.appendFileSync('steers',m.params.input[0].text+'\\n');if(m.params.input[0].text==='exit')process.exit(1);if(m.params.input[0].text==='refuse')return send({id:m.id,error:{code:-32600,message:'no active turn to steer'}});return send({id:m.id,result:{turnId:m.params.expectedTurnId}});}
 if(m.method==='turn/interrupt'){clearTimeout(timer);send({id:m.id,result:{}});send({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'interrupted'}}});}
});`;

const delay = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** Git in a test repository, with a fixed identity. */
const gitIn =
  (cwd: string) =>
  (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args], {
      cwd,
      env: gitEnvironment(),
      encoding: 'utf8',
    });

/** Every event of a session, page by page. */
const allEvents = (manager: NativeSessionManager, id: string) => {
  const all: NativeSessionEvent[] = [];
  for (let after = 0; ; ) {
    const page = manager.read('owner', id, after, 500);
    all.push(...page.events);
    if (!page.hasMore) return all;
    after = page.cursor;
  }
};

async function until(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 12_000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('Test condition timed out');
    await delay();
  }
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * How a fixture's processes are launched: this Node, with the fixture's random home, its state
 * root or its runner as one whole argument. A process that only names a file in that home, such as
 * a log reader, is somebody else's and is never signaled.
 */
const argvPattern = (home: string) =>
  `^(${literal(process.execPath)}|node) (.* )?(/private)?${literal(home)}(/state(/eval-host)?|/codex)?( |$)`;

/** How long teardown keeps killing before it reports a survivor. */
const SWEEP_MS = 3_000;

/**
 * Stops everything a fixture started once its test process is gone, however it went. The test
 * runner kills a timed-out file with SIGKILL, so no handler inside it can; the detached hosts are
 * in groups of their own and would run on. The pattern comes on stdin; end of input without `done`
 * means the test process died.
 */
const reaper = `
IFS= read -r pattern && [ -n "$pattern" ] || exit 0
IFS= read -r finished && exit 0
tries=0
while [ $tries -lt 60 ]; do
  pids=$(pgrep -f "$pattern"); status=$?
  [ $status -eq 1 ] && exit 0
  for pid in $pids; do kill -9 -- "-$pid"; kill -9 "$pid"; done
  tries=$((tries + 1)); sleep 0.05
done
`;

/** Starts the reaper for one fixture home; the result dismisses it. */
function guardHome(home: string): () => void {
  const child = spawn('/bin/sh', ['-c', reaper], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.stdin.write(`${argvPattern(home)}\n`);
  child.unref();
  if (child.stdin instanceof Socket) child.stdin.unref();
  let guarding = true;
  return () => {
    if (guarding) child.stdin.end('done\n');
    guarding = false;
  };
}

/** Kills each process and, when it leads one, its group. */
function killAll(pids: number[]): void {
  for (const pid of pids)
    for (const target of [-pid, pid])
      try {
        process.kill(target, 'SIGKILL');
      } catch (error) {
        if (!['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
}

/**
 * Kills everything started from a fixture home: supervisor, host, runners and their descendants
 * all carry it in their argv. Synchronous, so a `finally` or `after` needs no await.
 */
function sweepHome(home: string): void {
  const deadline = Date.now() + SWEEP_MS;
  for (let left = nativeStack(home); left.length; left = nativeStack(home)) {
    assert.ok(Date.now() < deadline, `fixture processes outlived teardown: ${left.join(', ')}`);
    killAll(left);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

interface DurabilityFixtureOptions {
  manualTurns?: boolean;
}

function setup(options: DurabilityFixtureOptions = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'native-durability-'));
  writeFileSync(join(cwd, 'codex'), fixture);
  if (options.manualTurns) writeFileSync(join(cwd, '.manual-turns'), '');
  chmodSync(join(cwd, 'codex'), 0o700);
  const dismissReaper = guardHome(cwd);
  const oldPath = process.env.PATH;
  process.env.PATH = `${cwd}${delimiter}${oldPath}`;
  return {
    cwd,
    root: join(cwd, 'state'),
    async completeTurn() {
      const ready = join(cwd, '.turn-ready');
      await until(() => existsSync(ready));
      writeFileSync(join(cwd, readFileSync(ready, 'utf8')), '');
    },
    restore() {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      sweepHome(cwd);
      dismissReaper();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

// Supervisor and host carry the unique home in their argv, so a failed or slow start
// can still be found and killed even before host.json names them.
function nativeStack(root: string): number[] {
  const found = spawnSync('pgrep', ['-f', argvPattern(root)], { encoding: 'utf8' });
  // Status 1 is no match. Any other failure proves nothing, so it never counts as an empty stack.
  if (found.status !== 0 && found.status !== 1)
    throw new Error(`pgrep failed: ${found.stderr}`, { cause: found.error });
  return found.stdout.split('\n').filter(Boolean).map(Number);
}

/** Minimum time teardown keeps killing and polling after its first kill pass. */
const KILL_GRACE_MS = 250;

/**
 * The detached supervisor leads its own process group, which its host and census
 * `ps` join; killing the group reaches a host forked after a snapshot. A host whose
 * group is gone is killed directly. Teardown is confirmed, never assumed.
 */
async function stopNativeStack(
  fixture: ReturnType<typeof setup>,
  deadline = Date.now() + 3_000,
): Promise<void> {
  // The first kill pass always runs, and the stack gets a short grace to be reaped, even
  // when the caller's deadline has already passed; a late deadline must never skip cleanup.
  const stopBy = Math.max(deadline, Date.now() + KILL_GRACE_MS);
  let stack = nativeStack(fixture.root);
  while (stack.length) {
    killAll(stack);
    if (Date.now() >= stopBy) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
    stack = nativeStack(fixture.root);
  }
  fixture.restore();
  assert.deepEqual(nativeStack(fixture.root), [], 'no supervisor or host outlives the test');
}

/** A committed test repository, and Git in it. */
function testRepository() {
  const repo = mkdtempSync(join(tmpdir(), 'native-turn-repo-'));
  const git = gitIn(repo);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'base\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  return { repo, git };
}

/**
 * Record an event on a session as its adapter would, after the fact: the one place tests reach
 * the manager's private session table and append path, so a rename breaks only this helper.
 */
function appendLateEvent(manager: NativeSessionManager, record: unknown, type: 'session.closed') {
  const append: unknown = Reflect.get(manager, 'append');
  assert.ok(typeof append === 'function');
  append.call(manager, record, { type });
}
function sessionRecordOf(manager: NativeSessionManager, id: string): unknown {
  const sessions: unknown = Reflect.get(manager, 'sessions');
  assert.ok(sessions instanceof Map);
  return sessions.get(id);
}

export {
  allEvents,
  appendLateEvent,
  delay,
  fixture,
  gitIn,
  nativeStack,
  sessionRecordOf,
  setup,
  stopNativeStack,
  sweepHome,
  testRepository,
  until,
};
