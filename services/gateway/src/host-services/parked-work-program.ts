import { UNLOCK_STALE_INDEX_LOCK_COMMAND } from '../prepare/stale-index-lock.js';

import { PARKED_IGNORED_PROGRAM } from './parked-work-ignored-program.js';

// Runs as one owned slot command, never in the gateway request loop.
export const PARKED_WORK_PROGRAM = String.raw`
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const UNLOCK_STALE_INDEX_LOCK = ${JSON.stringify(UNLOCK_STALE_INDEX_LOCK_COMMAND)};
const input = JSON.parse(process.argv[1]);
// Set before the first change to the checkout: only a refusal before it may be retried.
let mutated = false;
const repo = input.repo.startsWith('~/') ? path.join(os.homedir(), input.repo.slice(2)) : input.repo;
const temporary = input.op==='waitIndex' ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'farm-park-'));
const env = { ...process.env };
for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_ALTERNATE_OBJECT_DIRECTORIES','GIT_COMMON_DIR','GIT_NAMESPACE','GIT_PREFIX']) delete env[key];
env.GIT_OPTIONAL_LOCKS = '0';
const config = ['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','commit.gpgSign=false','-c','gc.auto=0','-c','maintenance.auto=false','-c','submodule.recurse=false','-C',repo];
function fail(code, message, details) { throw Object.assign(new Error(message), {code}, details); }
const INDEX_LOCKED=/Unable to create '[^'\n]*\/index\.lock': File exists/;
// The caller kills the whole command at timeoutMs. Stopping 10 s earlier names the Git step it
// stopped at. Reads after a finished mutation get the full timeout, so the mutation's result
// is not reported as a timeout.
const startedAt = Date.now();
const timeoutMs = Number.isFinite(input.timeoutMs) ? input.timeoutMs : 120000;
let deadline = startedAt + (Number.isFinite(input.budgetMs) ? input.budgetMs : timeoutMs - 10000);
function finishing() { deadline = Math.max(deadline, startedAt + timeoutMs - 1000); }
// Git reads its input from a file. spawnSync's input option uses a socket, and on macOS a
// multi-megabyte input (the index archive) sometimes never reached EOF: Git waited out the budget.
function inputFile(input) {
  const file = path.join(temporary,'git-stdin');
  fs.writeFileSync(file,input);
  return fs.openSync(file,'r');
}
function git(args, options = {}) {
  const gitEnv = options.localOnly ? { ...env, GIT_NO_LAZY_FETCH: '1' } : env;
  const remaining = deadline - Date.now();
  const step = [args.find((arg, i) => !arg.startsWith('-') && args[i-1] !== '-C' && args[i-1] !== '-c')].concat(args.filter(arg => arg.startsWith('--') && !arg.includes('=')).slice(0,2)).join(' ');
  if (remaining <= 0) fail('GIT_TIMEOUT', 'Parked-work ran out of its time budget before Git ' + step);
  const limit = Math.min(options.timeout || Infinity, remaining);
  const stdin = options.input ? inputFile(options.input) : 'ignore';
  let result;
  try { result = cp.spawnSync('git', config.concat(args), { timeout: limit, env: options.index ? { ...gitEnv, GIT_INDEX_FILE: options.index } : gitEnv, stdio: [stdin,'pipe','pipe'], encoding: null, maxBuffer: 64 * 1024 * 1024 }); }
  finally { if (stdin !== 'ignore') fs.closeSync(stdin); }
  if (result.error && result.error.code === 'ETIMEDOUT' && limit === remaining) fail('GIT_TIMEOUT', 'Git ' + step + ' did not finish within the ' + (remaining / 1000).toFixed(1) + 's left of the parked-work budget');
  if (result.status !== 0 && !(options.allow || []).includes(result.status)) fail('GIT_FAILED', 'Git ' + args[0] + ' failed with exit ' + result.status + ': ' + (result.stderr || '').toString().slice(-500), {indexLocked:INDEX_LOCKED.test((result.stderr || '').toString())});
  return { status: result.status, stdout: result.stdout || Buffer.alloc(0) };
}
const text = (args, options) => git(args, options).stdout.toString('utf8').trim();
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const safe = value => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/.test(value) && !value.includes('..') && !value.endsWith('.lock') ? value : 'key-' + hash(value).slice(0,32);
const slotKey = safe(input.slotId);
const root = 'refs/farmslot/parked/';
const prefix = root + slotKey + '/';
const metadataRef = ref => ref.replace(root, 'refs/farmslot/parked-meta/');
function exists(file) { try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; } }
function nul(buffer) { return buffer.toString('utf8').split('\0').filter(Boolean); }
function refSha(ref) { const r = git(['rev-parse','--verify','--quiet',ref], { allow:[1,128] }); return r.status === 0 ? r.stdout.toString('utf8').trim() : null; }
function repositoryKey() {
  if (input.repoKey !== undefined) {
    if (typeof input.repoKey !== 'string' || !/^[a-f0-9]{64}$/.test(input.repoKey)) fail('INVALID_METADATA','Invalid trusted repository identity');
    return input.repoKey;
  }
  const common = text(['rev-parse','--git-common-dir']);
  return hash(path.resolve(repo, common));
}
function branch() { return text(['symbolic-ref','--quiet','--short','HEAD'], {allow:[1]}) || 'HEAD'; }
function stageEntries(buffer) {
  return nul(buffer).map(line => { const tab = line.indexOf('\t'); const fields = line.slice(0,tab).split(' '); return { mode:fields[0], sha:fields[1], stage:Number(fields[2]), file:line.slice(tab+1) }; });
}
function treeFromEntries(entries, name) {
  const index = path.join(temporary, name);
  git(['read-tree','--empty'], {index});
  if (entries.length) git(['update-index','-z','--index-info'], {index,input:Buffer.from(entries.map(e => e.mode+' '+e.sha+'\t'+e.file+'\0').join(''))});
  return text(['write-tree','--missing-ok'], {index});
}
function makeTree(entries) { return text(['mktree','-z','--missing'], {input:Buffer.from(entries.map(e => e.mode+' '+e.type+' '+e.sha+'\t'+e.file+'\0').join(''))}); }
function commit(tree, parents, message) {
  return text(['-c','user.name=Farmslot','-c','user.email=parked-work@farmslot.invalid','commit-tree',tree].concat(parents.flatMap(p => ['-p',p])), {input:Buffer.from(message+'\n')});
}
function readObjects(names) {
  if(!names.length)return [];
  const output=git(['cat-file','--batch'],{input:Buffer.from(names.join('\n')+'\n')}).stdout;
  let offset=0;
  return names.map(() => {
    const end=output.indexOf(10,offset); if(end<0)fail('INVALID_METADATA','Incomplete Git object response');
    const header=output.subarray(offset,end).toString('utf8').split(' '); offset=end+1;
    if(header[1]==='missing')return null;
    const size=Number(header[2]);
    if(!Number.isSafeInteger(size)||size<0||offset+size>=output.length)fail('INVALID_METADATA','Invalid Git object size');
    const object={type:header[1],body:output.subarray(offset,offset+size)}; offset+=size+1; return object;
  });
}
${PARKED_IGNORED_PROGRAM}
// Waits for a live index writer. A lock its killed writer left behind is removed once it is old
// enough to be proven orphaned, which can happen while waiting.
function waitForIndex(indexPath, limitMs = Infinity) {
  const lock = path.resolve(repo,indexPath)+'.lock';
  const found = exists(lock);
  if(!found) return;
  const waitMs = Math.min(limitMs, typeof input.lockWaitMs === 'number' && input.lockWaitMs > 0 ? input.lockWaitMs : 60000);
  const until=Date.now()+waitMs, sleeper=new Int32Array(new SharedArrayBuffer(4));
  let unlockAt=found.mtimeMs+31000, announced=false;
  while(exists(lock)) {
    if(Date.now()>=unlockAt) {
      const unlock=cp.spawnSync('bash',['-c',UNLOCK_STALE_INDEX_LOCK],{cwd:repo,env,stdio:['ignore','ignore','inherit'],timeout:20000});
      if(unlock.error) process.stderr.write('Could not check whether '+lock+' is orphaned: '+unlock.error.message+'\n');
      unlockAt=Date.now()+5000;
      continue;
    }
    if(!announced) process.stderr.write('Waiting for Git index lock '+lock+'\n');
    announced=true;
    const remaining=until-Date.now();
    if(remaining<=0) fail('GIT_BUSY','Git index lock '+lock+' did not settle within '+waitMs+'ms; no lock was removed');
    Atomics.wait(sleeper,0,0,Math.min(50,remaining));
  }
}
function snapshot(full) {
  const head = text(['rev-parse','HEAD']);
  const currentBranch = branch();
  const indexPath = text(['rev-parse','--git-path','index']);
  const normalized = path.join(temporary,'original-index');
  fs.copyFileSync(path.resolve(repo,indexPath),normalized);
  git(['update-index','--no-split-index'], {index:normalized});
  const stages = git(['ls-files','--stage','-z'], {index:normalized}).stdout;
  const flags = git(['ls-files','-v','-z'], {index:normalized}).stdout;
  const entries = stageEntries(stages);
  const working = path.join(temporary,'working-index');
  // A copied index can trust same-size/same-mtime entries and miss a real edit.
  // Rebuild the temporary index with zero stat-cache entries; never touch the real index.
  git(['read-tree','--empty'], {index:working});
  if(entries.length) git(['update-index','-z','--index-info'], {index:working,input:stages});
  git(['add','--all','--','.'], {index:working});
  // Save ignored collisions and files that a reset's ignore rules would expose to clean.
  const extra=[];
  for(const ref of input.extraRefs||[]) { const sha=refSha(ref); if(sha)extra.push([ref,sha]); }
  const targets=[...new Set(text(['rev-parse',...[head,...(input.targetTrees||[]),...extra.map(pair=>pair[1])].map(ref=>ref+'^{tree}')]).split('\n'))];
  const collisionPaths = new Set(exposedIgnoredPaths(targets));
  for (const target of targets) {
    for (const file of nul(git(['ls-tree','-r','-z','--name-only',target]).stdout)) if (exists(path.join(repo,file))) collisionPaths.add(file);
  }
  // add --all staged every unignored path with its content; only ignored collisions need --force.
  if (collisionPaths.size) for (const file of nul(git(['ls-files','-z'], {index:working}).stdout)) collisionPaths.delete(file);
  if (collisionPaths.size) git(['--literal-pathspecs','add','--force','--pathspec-from-file=-','--pathspec-file-nul'], {index:working,input:Buffer.from([...collisionPaths].join('\0')+'\0')});
  const savedEntries = stageEntries(git(['ls-files','--stage','-z'], {index:working}).stdout);
  const originalLinks = new Set(entries.filter(e => e.mode === '160000').map(e => e.file));
  const nestedCheckouts = savedEntries.filter(e => e.mode === '160000' && !originalLinks.has(e.file)).map(e => e.file);
  if (nestedCheckouts.length) fail('NESTED_WORKSPACE','Retain the nested checkout through the existing workspace collector before retrying: '+nestedCheckouts.join(', '),{nestedCheckouts});
  const worktreeTreeSha = text(['write-tree'], {index:working});
  const fingerprint = hash(JSON.stringify({head,branch:currentBranch,stages:hash(stages),flags:hash(flags),tree:worktreeTreeSha,extra,targets}));
  const staged = git(['diff','--cached','--quiet','HEAD','--'], {index:normalized,allow:[1]}).status !== 0;
  const specialFlags = nul(flags).some(line => line[0] === 'S' || line[0] !== line[0].toUpperCase());
  const dirty = staged || specialFlags || worktreeTreeSha !== text(['rev-parse','HEAD^{tree}']);
  const result = {head,branch:currentBranch,worktreeTreeSha,fingerprint,dirty,extra,repoKey:repositoryKey(),namespace:prefix};
  if (full && dirty) {
    const raw = text(['hash-object','-w','--stdin'], {input:fs.readFileSync(normalized)});
    const roots = [{mode:'100644',type:'blob',sha:raw,file:'index'}];
    for (let stage=0;stage<4;stage++) roots.push({mode:'040000',type:'tree',sha:treeFromEntries(entries.filter(e=>e.stage===stage),'stage-'+stage),file:'stage'+stage});
    result.indexArchiveSha = commit(makeTree(roots),[head],'Parked index state');
  }
  return result;
}
function inventory() {
  const lines = text(['for-each-ref','--format=%(refname)%00%(objectname)',root]);
  const rows = lines ? lines.split('\n').map(line => { const p=line.split('\0'); return {ref:p[0],headSha:p[1]}; }) : [];
  const selected = rows.filter(r => r.ref.startsWith(prefix) || r.ref.slice(root.length).split('/').length === 2);
  if (!selected.length) return {repoKey:repositoryKey(),namespace:prefix,items:[]};
  const objects=readObjects(selected.map(row=>metadataRef(row.ref)));
  for(const [i,row] of selected.entries()) {
    const object=objects[i];
    if(!object){row.metadata=null;continue;}
    if(object.type!=='blob'||object.body.length>2*1024*1024)fail('INVALID_METADATA','Invalid parked receipt object');
    row.metadata=object.body.toString('utf8');
  }
  return {repoKey:repositoryKey(),namespace:prefix,items:selected};
}
function park() {
  if(input.checks && input.checks.branch && branch() !== input.checks.branch) return {receipts:[],fingerprint:null,repoKey:repositoryKey(),namespace:prefix};
  const currentHead=text(['rev-parse','HEAD']);
  if(!input.sourceHeads && input.checks && input.checks.headSha && currentHead !== input.checks.headSha) return {receipts:[],fingerprint:null,repoKey:repositoryKey(),namespace:prefix};
  if(!input.sourceHeads && input.checks && input.checks.baseSha && git(['merge-base','--is-ancestor',input.checks.baseSha,currentHead], {allow:[1,128]}).status !== 0) return {receipts:[],fingerprint:null,repoKey:repositoryKey(),namespace:prefix};
  const state=input.includeWorktree === false ? null : snapshot(true);
  if(state && input.checks) {
    if((input.checks.branch && state.branch!==input.checks.branch) || (input.checks.headSha && state.head!==input.checks.headSha) || (input.checks.baseSha && state.head!==currentHead && git(['merge-base','--is-ancestor',input.checks.baseSha,state.head],{allow:[1,128]}).status!==0))return {receipts:[],fingerprint:null,repoKey:repositoryKey(),namespace:prefix};
  }
  const heads = input.sourceHeads ? input.sourceHeads.slice() : [{branch:state ? state.branch : branch(),headSha:state ? state.head : currentHead,current:true}];
  if(state) for(const pair of state.extra) heads.push({branch:pair[0].replace('refs/heads/',''),headSha:pair[1]});
  const repoKey=repositoryKey(), receipts=[], creates=[], seen=new Set();
  for(let item of heads) {
    const resolved=refSha(item.headSha+'^{commit}');
    if(!resolved)continue;
    item={...item,headSha:resolved};
    if(input.sourceHeads && input.checks && input.checks.headSha && item.headSha!==input.checks.headSha)continue;
    if(input.sourceHeads && input.checks && input.checks.baseSha && git(['merge-base','--is-ancestor',input.checks.baseSha,item.headSha],{allow:[1,128]}).status!==0)continue;
    const dirty=!!(state && item.current && state.dirty);
    const fingerprint=dirty ? hash(JSON.stringify([item.headSha,item.branch,state.worktreeTreeSha,state.fingerprint])) : hash(JSON.stringify([item.headSha,item.branch]));
    const key=hash(JSON.stringify([input.purpose,item.branch,item.headSha,fingerprint,dirty]));
    const ref=prefix+safe(input.operationKey)+'/'+key;
    if(seen.has(ref))continue; seen.add(ref);
    const meta=metadataRef(ref), existing=refSha(ref), existingMeta=refSha(meta);
    if(existing && existingMeta) {
      const metadata=git(['cat-file','blob',existingMeta]).stdout.toString('utf8'), saved=JSON.parse(metadata);
      if(saved.ref!==ref || saved.headSha!==existing || saved.sourceHeadSha!==item.headSha || saved.branch!==item.branch) fail('INVALID_METADATA','Parked snapshot identity changed');
      receipts.push({ref,headSha:existing,metadata}); continue;
    }
    if(existing || existingMeta) fail('PARTIAL_PARK','A parked snapshot has incomplete metadata; repair it before retrying');
    const headSha=dirty ? commit(state.worktreeTreeSha,[item.headSha,state.indexArchiveSha],'Parked working tree') : item.headSha;
    const baseSha=input.baseSha || refSha('refs/remotes/origin/'+input.defaultBranch) || item.headSha;
    const revisions=git(['rev-list',item.headSha,'--not'].concat(input.notRevs || [baseSha,'--remotes'])).stdout.toString('utf8').trim();
    if(input.onlyThreatened && !dirty && !revisions) continue;
    const record={storageVersion:1,slotId:input.slotId,ref,metadataRef:meta,branch:item.branch,baseSha,headSha,sourceHeadSha:item.headSha,commits:revisions?revisions.split('\n'):[],parkedAt:input.at,kind:dirty?'worktree':'commits',purpose:input.purpose,operationKey:input.operationKey,repoKey,fingerprint:state ? state.fingerprint : fingerprint};
    if(dirty) { record.indexArchiveSha=state.indexArchiveSha; record.worktreeTreeSha=state.worktreeTreeSha; record.ignoredVerified=true; }
    if(input.runId) record.runId=input.runId;
    const json=JSON.stringify(record), blob=text(['hash-object','-w','--stdin'], {input:Buffer.from(json)});
    creates.push('create '+ref+' '+headSha, 'create '+meta+' '+blob);
    receipts.push({ref,headSha,metadata:json});
  }
  if(creates.length) git(['update-ref','--stdin'], {input:Buffer.from('start\n'+creates.join('\n')+'\nprepare\ncommit\n')});
  return {receipts,fingerprint:state?state.fingerprint:null,repoKey,namespace:prefix};
}
function verify() {
  const state=snapshot(false);
  if(state.fingerprint !== input.expectedFingerprint) fail('WORK_CHANGED','Local work changed after parking; capture it again');
  verifySaved();
  return state;
}
function verifySaved() {
  for(const saved of input.saved || []) {
    if(refSha(saved.ref) !== saved.headSha || !refSha(metadataRef(saved.ref))) fail('SNAPSHOT_MISSING','A required parked snapshot is missing');
  }
}
// What a prepare command could destroy, compared between its commands: HEAD, branch, index flags,
// local branch tips, the content of every changed or untracked file, and the content of ignored
// files the target trees track. Ignored files no target tracks are never reset or cleaned by a
// prepare command. Cheap next to snapshot(); prepare's next command compares it to tell whether
// anything else wrote in between.
function fileDigest(file) {
  const full=path.join(repo,file.replace(/\/+$/,''));
  const stat=exists(full);
  if(!stat) return 'absent';
  if(stat.isSymbolicLink()) return 'link:'+fs.readlinkSync(full);
  // A directory where a target has a file (or an ignored directory a reset may expose): its
  // whole content counts, so a file written inside it later is a change too.
  if(stat.isDirectory()) return 'dir:'+hash(fs.readdirSync(full).sort().map(name => name+'\0'+fileDigest(path.join(file.replace(/\/+$/,''),name))).join('\n'));
  if(!stat.isFile()) return 'kind:'+stat.mode;
  return stat.mode+':'+hash(fs.readFileSync(full));
}
function changedPaths(status) {
  const fields=status.toString('utf8').split('\0'), files=[];
  for(let i=0;i<fields.length;i++) {
    const entry=fields[i];
    if(entry.startsWith('1 ')) files.push(entry.split(' ').slice(8).join(' '));
    else if(entry.startsWith('2 ')) { files.push(entry.split(' ').slice(9).join(' ')); i++; }
    else if(entry.startsWith('u ')) files.push(entry.split(' ').slice(10).join(' '));
    else if(entry.startsWith('? ')) files.push(entry.slice(2));
  }
  return files;
}
// Ignored paths a reset or checkout to one of the trees could overwrite: a tracked file at or
// under an ignored entry, and an ignored directory standing where a tree has a file. Each is
// reported as the worktree path whose content counts (the directory itself for the latter).
function ignoredTrackedPaths(trees) {
  const ignored=nul(git(['ls-files','--others','--ignored','--exclude-standard','--directory','-z']).stdout);
  if(!ignored.length || !trees.length) return [];
  const bare=entry => entry.replace(/\/+$/,'');
  const files=new Set();
  for(const tree of trees) {
    // A long ignored list would overflow argv: list the whole tree and filter instead.
    const listed=ignored.length > 1000
      ? nul(git(['ls-tree','-r','-z','--name-only',tree]).stdout).filter(file => ignored.some(entry => file === bare(entry) || (entry.endsWith('/') && file.startsWith(entry))))
      : nul(git(['ls-tree','-r','-z','--name-only',tree,'--',...new Set(ignored.flatMap(entry => [entry,bare(entry)]))]).stdout);
    for(const file of listed) files.add(ignored.includes(file+'/') ? file+'/' : file);
  }
  return [...files].sort();
}
function quickState(trees = input.stateTrees||[]) {
  const head=git(['rev-parse','--verify','--quiet','HEAD'], {allow:[1]}).stdout.toString('utf8').trim();
  const status=git(['status','--porcelain=v2','-z','--untracked-files=all','--ignore-submodules=none']).stdout;
  const flags=git(['ls-files','-v','-z']).stdout;
  const refs=git(['for-each-ref','--format=%(refname)%00%(objectname)','refs/heads']).stdout;
  const headTree=head ? text(['rev-parse',head+'^{tree}']) : '';
  // Ignored files the restored ignore rules of HEAD or a target would hand to git clean.
  const exposed=trees.length || headTree ? exposedIgnoredPaths([...new Set([headTree,...trees].filter(Boolean))]) : [];
  const contents=[...new Set([...changedPaths(status),...ignoredTrackedPaths(trees),...exposed])].sort().map(file => file+'\0'+fileDigest(file));
  return hash(JSON.stringify({head,branch:branch(),status:hash(status),flags:hash(flags),refs:hash(refs),contents:hash(contents.join('\n'))}));
}
// Another Git process can take the index after waitForIndex and before the command: the checks in
// between take seconds. A locked attempt runs again only while everything the guard checked is as
// it was before it, so a command that got part of the way is reported, never repeated. No attempt
// starts too close to the command's own time limit. A lock that stays ends in GIT_BUSY.
const LOCK_RETRY_DELAYS_MS=[100,200,400,800,1600];
const LOCK_RETRY_WAIT_MS=15000;
const LOCK_RETRY_MIN_RUN_MS=30000;
function retryLocked(attempt, unchanged) {
  let result=attempt(), until=0;
  for(const delay of LOCK_RETRY_DELAYS_MS) {
    if(!result.locked) break;
    until=until||Math.min(Date.now()+LOCK_RETRY_WAIT_MS,deadline-LOCK_RETRY_MIN_RUN_MS);
    if(Date.now()>=until) break;
    process.stderr.write('Git index was locked by another process; retrying\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,delay);
    waitForIndex(text(['rev-parse','--git-path','index']),Math.max(1,until-Date.now()));
    if(!unchanged() || Date.now()>=deadline-LOCK_RETRY_MIN_RUN_MS) break;
    result=attempt();
  }
  return result;
}
function runCommand(unchanged) {
  const commandEnv={...env,GIT_CONFIG_PARAMETERS:(env.GIT_CONFIG_PARAMETERS?env.GIT_CONFIG_PARAMETERS+' ':'')+"'core.hooksPath=/dev/null' 'submodule.recurse=false'"};
  let again=false;
  mutated=true;
  const {r}=retryLocked(() => {
    // The first attempt has the caller's limit; a later one stops in time to report itself.
    const timeout=again ? Math.max(1,deadline-Date.now()) : undefined;
    again=true;
    const r=cp.spawnSync('bash',['-c',input.command],{cwd:repo,env:commandEnv,encoding:'utf8',maxBuffer:64*1024*1024,timeout});
    return {r,locked:r.status!==0 && INDEX_LOCKED.test(r.stderr||'')};
  }, unchanged);
  finishing();
  return {stdout:r.stdout||'',stderr:r.stderr||'',exitCode:r.status === null?1:r.status,state:quickState()};
}
// One restore step. Git takes the index lock before it changes anything, so a locked step did
// nothing. The trees are what restore checks out: an ignored file they track counts as work.
function restoreStep(trees, step) {
  const before=quickState(trees);
  const {error}=retryLocked(() => {
    try { step(); return {}; }
    catch(error) { if(!error.indexLocked) throw error; return {error,locked:true}; }
  }, () => quickState(trees)===before);
  if(error) throw error;
}
function mutate() {
  waitForIndex(text(['rev-parse','--git-path','index']));
  verify();
  return runCommand(() => { verifySaved(); return snapshot(false).fingerprint === input.expectedFingerprint; });
}
// A later step under the same capture: the saved snapshots still exist, and the checkout is as the
// previous step left it. Anything else wrote in between: the caller parks again.
function mutateSaved() {
  waitForIndex(text(['rev-parse','--git-path','index']));
  const changed=() => {
    for(const [name,tree] of Object.entries(input.expectedTrees || {})) {
      const current=git(['rev-parse','--verify','--quiet',name+'^{tree}'], {allow:[1,128]}).stdout.toString('utf8').trim();
      if(current !== tree) return 'Target '+name+' moved since the capture; capture it again';
    }
    return quickState() !== input.expectedState ? 'Local work changed since the last step; capture it again' : null;
  };
  verifySaved();
  const reason=changed();
  if(reason) fail('WORK_CHANGED',reason);
  return runCommand(() => { verifySaved(); return !changed(); });
}
function restore() {
  waitForIndex(text(['rev-parse','--git-path','index']));
  verify();
  const saved=input.receipt;
  if(refSha(saved.ref) !== saved.headSha) fail('SNAPSHOT_MISSING','The selected parked snapshot is missing');
  const original=saved.sourceHeadSha||saved.headSha;
  const trees=saved.kind === 'worktree' ? [original,saved.worktreeTreeSha] : [original];
  let name=input.restoreBranch || 'restored/parked-'+hash(saved.ref).slice(0,12);
  if(input.restoreBranch && refSha('refs/heads/'+name)) fail('BRANCH_EXISTS','The replay branch already exists');
  if(!input.restoreBranch && refSha('refs/heads/'+name)) name+='-'+crypto.randomBytes(4).toString('hex');
  mutated=true;
  git(['clean','-fd']);
  restoreStep(trees, () => git(['reset','--hard','--no-recurse-submodules','HEAD']));
  restoreStep(trees, () => git(['checkout','-b',name,original]));
  if(saved.kind === 'worktree') {
    const working=path.join(temporary,'restore-index');
    git(['read-tree',original],{index:working});
    git(['read-tree','--reset','-u',saved.worktreeTreeSha],{index:working});
    const indexFile=text(['rev-parse','--git-path','index']);
    const target=path.resolve(repo,indexFile), lock=target+'.lock';
    let fd;
    restoreStep(trees, () => {
      try { fd=fs.openSync(lock,'wx',0o600); }
      catch(error) { if(error.code==='EEXIST') error.indexLocked=true; throw error; }
    });
    try { fs.writeFileSync(fd,git(['show',saved.indexArchiveSha+':index']).stdout); fs.closeSync(fd); fs.renameSync(lock,target); }
    catch(error) { try{fs.closeSync(fd);}catch(e){if(e.code!=='EBADF')throw e;} if(exists(lock))fs.unlinkSync(lock); throw error; }
  }
  finishing();
  return {branch:name,headSha:text(['rev-parse','HEAD']),fingerprint:snapshot(false).fingerprint};
}
function prune() {
  const protectedRefs=new Set(input.protectedRefs||[]), pruned=[];
  const before=Date.parse(input.before);
  let reachable=null;
  function remoteReachable() {
    if(reachable) return reachable;
    const advertised=new Set();
    for(const remote of text(['remote']).split('\n').filter(Boolean)) {
      const r=git(['ls-remote','--heads',remote],{allow:[1,2,128],timeout:10000});
      if(r.status===0) for(const line of r.stdout.toString('utf8').split('\n')) { const sha=line.split('\t')[0]; if(/^[a-f0-9]{40,64}$/.test(sha))advertised.add(sha); }
    }
    reachable=new Set(advertised);
    if(advertised.size) {
      const checked=git(['cat-file','--batch-check=%(objectname) %(objecttype)'],{localOnly:true,input:Buffer.from([...advertised].join('\n')+'\n')}).stdout.toString('utf8');
      const local=checked.split('\n').filter(l=>l.endsWith(' commit')).map(l=>l.split(' ')[0]);
      if(local.length) {
        // An incomplete local promisor graph is unknown, so retain every unproven head.
        const walked=git(['rev-list','--stdin'],{localOnly:true,allow:[128],input:Buffer.from(local.join('\n')+'\n')});
        if(walked.status===0) for(const sha of walked.stdout.toString('utf8').trim().split('\n')) if(sha)reachable.add(sha);
      }
    }
    return reachable;
  }
  const aged=record => !!record.parkedAt && Number.isFinite(Date.parse(record.parkedAt)) && Date.parse(record.parkedAt)<before;
  let ignoredOnly=new Map(), ignoredCheckError=null;
  // An unreadable object proves nothing about any snapshot: all stay, and the other rules go on.
  try { ignoredOnly=ignoredOnlySnapshots((input.receipts||[]).filter(record => !protectedRefs.has(record.ref) && !aged(record))); }
  catch(error) { if(error.code!=='GIT_FAILED')throw error; ignoredCheckError=error.message; }
  // A snapshot is also what keeps the commits under it reachable: they must be published.
  const mainline=ignoredOnly.size ? refSha('refs/remotes/origin/'+input.defaultBranch) : null;
  const walked=mainline ? git(['rev-list','--stdin'],{localOnly:true,allow:[128],input:Buffer.from([...new Set(ignoredOnly.values()),'^'+mainline].join('\n')+'\n')}) : null;
  const ahead=walked && walked.status===0 ? new Set(walked.stdout.toString('utf8').split('\n')) : null;
  const published=commit => (ahead && !ahead.has(commit)) || remoteReachable().has(commit);
  for(const record of input.receipts||[]) {
    if(protectedRefs.has(record.ref)||refSha(record.ref)!==record.headSha)continue;
    let reason=null;
    if(aged(record))reason='age';
    else if(ignoredOnly.has(record.ref)) { if(published(ignoredOnly.get(record.ref)))reason='ignored'; }
    else if(record.kind!=='worktree' && remoteReachable().has(record.headSha))reason='remote';
    if(!reason)continue;
    const meta=metadataRef(record.ref), old=refSha(meta);
    const fact={...record,prunedAt:input.at,pruneReason:reason};
    const blob=text(['hash-object','-w','--stdin'],{input:Buffer.from(JSON.stringify(fact))});
    git(['update-ref','--stdin'],{input:Buffer.from('start\ndelete '+record.ref+' '+record.headSha+'\n'+(old?'update '+meta+' '+blob+' '+old:'create '+meta+' '+blob)+'\nprepare\ncommit\n')});
    pruned.push(fact);
  }
  return {pruned,ignoredCheckError};
}
try {
  let value;
  if(input.op==='waitIndex') { waitForIndex(text(['rev-parse','--git-path','index'])); value=true; }
  else if(input.op==='park')value=park();
  else if(input.op==='list')value=inventory();
  else if(input.op==='lookup') { const sha=refSha(input.ref); const meta=refSha(metadataRef(input.ref)); value={headSha:sha,metadata:meta?git(['cat-file','blob',meta]).stdout.toString('utf8'):null}; }
  else if(input.op==='mutate')value=mutate();
  else if(input.op==='mutateSaved')value=mutateSaved();
  else if(input.op==='restore')value=restore();
  else if(input.op==='prune')value=prune();
  else fail('INVALID_OPERATION','Unknown parked-work operation');
  process.stdout.write(JSON.stringify({ok:true,value})+'\n');
} catch(error) {
  process.stdout.write(JSON.stringify({ok:false,code:error.code||'PARK_FAILED',message:error.code?error.message:'Parked-work operation failed',nestedCheckouts:mutated?undefined:error.nestedCheckouts})+'\n');
  process.exitCode=error.code==='WORK_CHANGED'?42:1;
} finally { if(temporary) fs.rmSync(temporary,{recursive:true,force:true}); }
`;
