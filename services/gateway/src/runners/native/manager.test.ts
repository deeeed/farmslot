import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import { NativeSessionManager } from './manager.js';

const fixture = `#!/usr/bin/env node
if(process.argv.includes('--version')) { console.log('native-fixture 1'); process.exit(0); }
const readline = require('node:readline');
const send = message => process.stdout.write(JSON.stringify(message)+'\\n');
readline.createInterface({input:process.stdin}).on('line', line => {
 const m=JSON.parse(line);
 if(m.method==='initialize') send({id:m.id,result:{}});
 if(m.method==='thread/start' || m.method==='thread/resume') send({id:m.id,result:{thread:{id:'owned-thread'}}});
 if(m.method==='turn/start') send({id:m.id,result:{turn:{id:'accepted-but-not-started'}}});
});`;

test('manager owns exact sessions and queues new input until the accepted turn runs', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'native-manager-test-'));
  const oldPath = process.env.PATH;
  const executable = join(cwd, 'codex');
  await writeFile(executable, fixture);
  await chmod(executable, 0o755);
  process.env.PATH = `${cwd}${delimiter}${oldPath}`;
  const manager = new NativeSessionManager(join(cwd, 'state'));
  try {
    const session = await manager.create('owner', { runner: 'codex', cwd });
    assert.deepEqual(manager.list('other'), []);
    assert.throws(() => manager.read('other', session.id), /not found/);
    await assert.rejects(manager.close('other', session.id), /not found/);
    await assert.rejects(
      manager.create('other', { runner: 'codex', cwd, resumeSessionId: session.nativeSessionId }),
      /owned/,
    );
    await assert.rejects(
      manager.create('owner', { runner: 'codex', cwd, resumeSessionId: session.nativeSessionId }),
      /input owner/,
    );
    await manager.send('owner', session.id, 'first', 'hello');
    assert.equal(manager.read('owner', session.id).session.state, 'waiting');
    await manager.send('owner', session.id, 'first', 'hello');
    await assert.rejects(manager.send('owner', session.id, 'first', 'different'), /different text/);
    const queued = await manager.send('owner', session.id, 'second', 'next');
    assert.equal(queued.queued, true);
    assert.equal(queued.submitted, false);
    assert.equal(queued.accepted, false);
    await assert.rejects(
      manager.respond('owner', session.id, 'foreign', { decision: 'approve' }),
      /stale/,
    );
    const closing = manager.close('owner', session.id);
    assert.equal(manager.read('owner', session.id).session.state, 'closing');
    await closing;
    const cancelled = manager
      .read('owner', session.id)
      .commands.find((command) => command.commandId === 'second');
    assert.equal(cancelled?.queued, false);
    assert.equal(cancelled?.outcome, 'interrupted');
    await assert.rejects(
      manager.send('owner', session.id, 'closed', 'next'),
      /cannot accept input/,
    );
    const resumed = await manager.create('owner', {
      runner: 'codex',
      cwd,
      resumeSessionId: session.nativeSessionId,
    });
    assert.equal(resumed.nativeSessionId, session.nativeSessionId);
    await manager.close('owner', resumed.id);
  } finally {
    for (const session of manager.list('owner')) await manager.close('owner', session.id);
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('closing during startup aborts initialization and terminates the reserved input owner', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'native-manager-startup-'));
  const executable = join(cwd, 'codex');
  const release = join(cwd, 'release');
  const pidFile = join(cwd, 'pid');
  const oldPath = process.env.PATH;
  await writeFile(
    executable,
    `#!/usr/bin/env node
if(process.argv.includes('--version')) { console.log('fixture 1'); process.exit(0); }
const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize') { const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);send({id:m.id,result:{}});}},10); }
 if(m.method==='thread/start')send({id:m.id,result:{thread:{id:'startup-thread'}}});
});`,
  );
  await chmod(executable, 0o755);
  process.env.PATH = `${cwd}${delimiter}${oldPath}`;
  const manager = new NativeSessionManager(join(cwd, 'state'));
  const creating = manager.create('owner', { runner: 'codex', cwd });
  const cancelled = assert.rejects(creating, /Native runner closed/);
  const terminateFixture = async () => {
    if (!existsSync(pidFile)) return;
    try {
      process.kill(Number(await readFile(pidFile, 'utf8')), 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  t.after(async () => {
    try {
      await writeFile(release, 'ready');
      try {
        await cancelled;
      } finally {
        try {
          for (const session of manager.list('owner')) await manager.close('owner', session.id);
        } finally {
          // Cleanup also runs when a startup assertion failed.
          await terminateFixture();
        }
      }
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      await rm(cwd, { recursive: true, force: true });
    }
  });
  for (let attempt = 0; !existsSync(pidFile) && attempt < 1500; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert(existsSync(pidFile), 'Fixture must enter native initialization before close');
  const reserved = manager.list('owner')[0];
  assert.ok(reserved);
  assert.equal(reserved.state, 'starting');
  const closing = manager.close('owner', reserved.id);
  assert.equal(manager.read('owner', reserved.id).session.state, 'closing');
  await Promise.all([cancelled, closing]);
  const stopped = manager.read('owner', reserved.id).session;
  assert.equal(stopped.state, 'failed');
  assert.equal(stopped.processStopped, true);
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('close keeps a failed outcome on record and a second close closes the stopped session', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'native-manager-close-failure-'));
  const executable = join(cwd, 'codex');
  const oldPath = process.env.PATH;
  await writeFile(executable, fixture + "\nprocess.on('SIGTERM',()=>process.exit(23));\n");
  await chmod(executable, 0o755);
  process.env.PATH = `${cwd}${delimiter}${oldPath}`;
  const manager = new NativeSessionManager(join(cwd, 'state'));
  try {
    const session = await manager.create('owner', { runner: 'codex', cwd });
    await manager.close('owner', session.id);
    const result = manager.read('owner', session.id);
    assert.equal(result.session.state, 'failed');
    assert.deepEqual(
      result.events.filter((event) => event.type === 'session.closed').map((event) => event.status),
      ['failed'],
    );
    // Closing the stopped failed session closes it; its failure stays in its error and events.
    await manager.close('owner', session.id);
    const closed = manager.read('owner', session.id);
    assert.equal(closed.session.state, 'closed');
    assert.equal(closed.session.error, result.session.error);
    assert.deepEqual(
      closed.events.filter((event) => event.type === 'session.closed').map((event) => event.status),
      ['failed'],
    );
  } finally {
    for (const session of manager.list('owner')) await manager.close('owner', session.id);
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('early interrupt targets the accepted native turn before its first turn event', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'native-early-interrupt-'));
  const oldPath = process.env.PATH;
  await writeFile(
    join(cwd, 'codex'),
    fixture.replace(
      " if(m.method==='turn/start')",
      " if(m.method==='turn/interrupt') { send({id:m.id,result:{}}); send({method:'turn/completed',params:{threadId:'owned-thread',turn:{id:'accepted-but-not-started',status:'interrupted'}}}); }\n if(m.method==='turn/start')",
    ),
  );
  await chmod(join(cwd, 'codex'), 0o755);
  process.env.PATH = `${cwd}${delimiter}${oldPath}`;
  const manager = new NativeSessionManager(join(cwd, 'state'));
  try {
    const session = await manager.create('owner', { runner: 'codex', cwd });
    await manager.send('owner', session.id, 'early', 'interrupt this');
    assert.equal(manager.read('owner', session.id).session.state, 'waiting');
    await manager.interrupt('owner', session.id);
    for (
      let attempt = 0;
      manager.read('owner', session.id).session.state !== 'idle' && attempt < 100;
      attempt++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    const snapshot = manager.read('owner', session.id);
    assert.equal(snapshot.commands[0]?.outcome, 'interrupted');
    assert.equal(
      snapshot.events.some((event) => event.type === 'turn.started'),
      false,
    );
  } finally {
    for (const session of manager.list('owner')) await manager.close('owner', session.id);
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    await rm(cwd, { recursive: true, force: true });
  }
});
