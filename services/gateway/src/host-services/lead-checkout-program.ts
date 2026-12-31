import { UNLOCK_STALE_INDEX_LOCK_COMMAND } from '../prepare/stale-index-lock.js';

/**
 * ADR-088: the Git side of a lead-driven run's checkout. Runs as one owned slot command.
 *
 * `read` names what is in the checkout as Git trees. It lists the ignored paths apart: those whose
 * ignore rule the close would take away, or that it would write over. They are never saved or
 * deleted, because an ignored file can hold credentials, so a close refuses while there are any.
 * `unrecorded` lists what an interrupted close did not record and Git did not do itself.
 * `settle` deletes the files that tree recorded, and no others.
 * `probe` says whether the settle command of a fence token still runs. A token whose command never
 * started is revoked, so a late one cannot start either.
 */
export const LEAD_SETTLE_TIMEOUT_MS = 120_000;

export const LEAD_CHECKOUT_PROGRAM = String.raw`
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), cp = require('node:child_process');
const input = JSON.parse(process.argv[1]);
const UNLOCK_STALE_INDEX_LOCK = ${JSON.stringify(UNLOCK_STALE_INDEX_LOCK_COMMAND)};
// These would change what the paths given to Git below mean.
for (const kind of ['LITERAL','GLOB','NOGLOB','ICASE']) delete process.env['GIT_' + kind + '_PATHSPECS'];
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-lead-'));
process.on('exit', () => fs.rmSync(temporary, { recursive: true, force: true }));
// One checkout worker: a killed Git then leaves at most one file missing.
const CONFIG = ['-c','checkout.workers=1','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','gc.auto=0','-c','maintenance.auto=false','-c','submodule.recurse=false'];
class Refused extends Error {}
function git(args, { index, stdin, allow = [] } = {}) {
  let source = 'ignore';
  if (stdin !== undefined) {
    const file = path.join(temporary, 'stdin');
    fs.writeFileSync(file, stdin);
    source = fs.openSync(file, 'r');
  }
  const result = cp.spawnSync('git', [...CONFIG, ...args], { env: index ? { ...process.env, GIT_INDEX_FILE: index } : process.env, stdio: [source,'pipe','pipe'], encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (source !== 'ignore') fs.closeSync(source);
  if (result.error) throw result.error;
  if (result.status !== 0 && !allow.includes(result.status)) throw new Refused('git ' + args.filter(arg => !arg.startsWith('-'))[0] + ': ' + (result.stderr || 'exit ' + result.status).trim());
  return result;
}
const text = (args, options) => git(args, options).stdout.trim();
const nul = value => value.split('\0').filter(Boolean);
const list = (args, options) => nul(git(args, options).stdout);
// One Git command for all the paths, unless they are too long for one command line.
function listAt(args, paths) {
  const found = [];
  for (let from = 0, to = 0; from < paths.length; from = to) {
    for (let size = 0; to < paths.length && (to === from || size + Buffer.byteLength(paths[to]) < 100_000); to++) size += Buffer.byteLength(paths[to]) + 1;
    for (const file of list(['--literal-pathspecs',...args,'--',...paths.slice(from, to)])) found.push(file);
  }
  return found;
}
const joined = files => files.map(file => file + '\0').join('');
function lstat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}
const gitDir = text(['rev-parse','--absolute-git-dir']);
process.chdir(text(['rev-parse','--show-toplevel']));

// What of the files (a directory ends in /) the ignore rules under directory still ignore.
function ignoredUnder(directory, files) {
  if (!files.length) return new Set();
  const bare = file => file.replace(/\/$/, '');
  for (const file of files) if (file.endsWith('/')) fs.mkdirSync(path.join(directory, file), { recursive: true });
  const matched = new Set(list(['--git-dir=' + gitDir,'--work-tree=' + directory,'-C',directory,'check-ignore','--no-index','-z','--stdin'], { stdin: joined(files.map(bare)), allow: [1] }));
  return new Set(files.filter(file => matched.has(bare(file))));
}
function ignoredNow() {
  return list(['status','--porcelain','-z','--untracked-files=all','--ignored=matching','--no-renames','--ignore-submodules=all']).filter(entry => entry.startsWith('!! ')).map(entry => entry.slice(3));
}
// Ignored files that a checkout of tree would stop ignoring.
function exposedBy(tree, ignored) {
  const directory = fs.mkdtempSync(path.join(temporary, 'rules-')), index = path.join(temporary, 'rules-index');
  git(['read-tree',tree], { index });
  const rules = list(['ls-files','-z','--',':(glob)**/.gitignore'], { index });
  git(['--work-tree=' + directory,'checkout-index','-f','-z','--stdin'], { index, stdin: joined(rules) });
  // An untracked .gitignore that ignores itself (Husky writes one) stays, and so do its rules.
  let own = ignored.filter(file => path.posix.basename(file) === '.gitignore' && !lstat(path.join(directory, file)));
  for (const file of own) {
    fs.mkdirSync(path.join(directory, path.dirname(file)), { recursive: true });
    fs.copyFileSync(file, path.join(directory, file));
  }
  let still = ignoredUnder(directory, ignored);
  while (own.some(file => !still.has(file))) {
    for (const file of own) if (!still.has(file)) fs.rmSync(path.join(directory, file));
    own = own.filter(file => still.has(file));
    still = ignoredUnder(directory, ignored);
  }
  const exposed = ignored.filter(file => !still.has(file));
  // Part of a directory can stay ignored when the rule for all of it goes.
  const inside = new Map(exposed.filter(entry => entry.endsWith('/')).map(entry => [entry, []]));
  const files = listAt(['ls-files','--others','--ignored','--exclude-standard','-z'], [...inside.keys()]);
  for (const file of files) {
    let end = file.indexOf('/');
    while (end !== -1 && !inside.has(file.slice(0, end + 1))) end = file.indexOf('/', end + 1);
    if (end !== -1) inside.get(file.slice(0, end + 1)).push(file);
  }
  const kept = ignoredUnder(directory, files);
  return exposed.flatMap(entry => inside.get(entry)?.some(file => kept.has(file)) ? inside.get(entry).filter(file => !kept.has(file)) : [entry]);
}
// What a checkout of the files would write over: the file itself, or a file that stands where one of
// its directories has to go.
function inTheWay(files) {
  const folders = new Map(), blocked = new Map(), found = new Set();
  for (const file of files) {
    let stat;
    for (let end = file.indexOf('/'); end !== -1; end = file.indexOf('/', end + 1)) {
      const folder = file.slice(0, end);
      if (!folders.has(folder)) folders.set(folder, lstat(folder));
      stat = folders.get(folder);
      if (stat?.isDirectory()) continue;
      if (stat) blocked.set(file, folder);
      break;
    }
    if ((!stat || stat.isDirectory()) && lstat(file)) found.add(file);
  }
  // A sparse checkout does not make the directories it leaves out.
  const sparse = blocked.size && text(['config','--type=bool','--get','core.sparseCheckout'], { allow: [1] }) === 'true';
  const made = sparse ? list(['sparse-checkout','check-rules','-z'], { stdin: joined([...blocked.keys()]) }) : blocked.keys();
  for (const file of made) found.add(blocked.get(file));
  return [...found];
}
// How the disk spells an existing path: it can take another letter case for the same file. Hard links
// share an inode, so there can be more than one name.
function namesOnDisk(file) {
  const cut = file.lastIndexOf('/'), folder = cut === -1 ? '' : namesOnDisk(file.slice(0, cut))[0] + '/';
  const names = fs.readdirSync(folder || '.');
  if (names.includes(file.slice(cut + 1))) return [folder + file.slice(cut + 1)];
  const { dev, ino } = fs.lstatSync(file);
  return names.map(name => folder + name).filter(name => { const stat = lstat(name); return stat?.dev === dev && stat.ino === ino; });
}
// Ignored paths that one of the trees would no longer ignore, or would write over.
function hiddenFiles(trees, workTree) {
  const hidden = new Set();
  const changesRules = trees.filter(tree => list(['diff','--no-renames','--name-only','-z',workTree,tree,'--',':(glob)**/.gitignore']).length);
  const ignored = changesRules.length ? ignoredNow() : [];
  if (ignored.length) for (const tree of changesRules) for (const file of exposedBy(tree, ignored)) hidden.add(file);
  // A tree that tracks an ignored path would write over the file.
  const over = inTheWay(new Set(trees.flatMap(tree => list(['diff','--no-renames','--diff-filter=A','--name-only','-z',workTree,tree]))));
  if (over.length) {
    // On a disk that ignores letter case, a renamed file still answers to its old name.
    const fold = text(['config','--type=bool','--get','core.ignoreCase'], { allow: [1] }) === 'true' ? file => file.toLowerCase() : file => file;
    const shown = new Set(list(['ls-tree','-r','-z','--name-only',workTree]).map(fold));
    const covered = over.filter(file => !shown.has(fold(file)));
    for (const file of listAt(['ls-files','--others','-z'], covered.flatMap(namesOnDisk))) hidden.add(file);
  }
  return [...hidden].sort();
}
function treeOfIndex(index) {
  const tree = git(['write-tree'], { index, allow: [1,128] });
  // An index with merge conflicts has no tree; its listing still identifies it.
  return tree.status === 0 ? tree.stdout.trim() : text(['hash-object','--stdin'], { stdin: git(['ls-files','-s'], { index }).stdout });
}
// Stores every file as it is, new ones included. The real index stays as it was.
function readFiles(trees) {
  const index = path.join(temporary, 'index');
  const source = text(['rev-parse','--git-path','index']);
  const found = lstat(source);
  if (found) {
    fs.copyFileSync(source, index);
    // Git rereads a file whose time is not older than the index. A copy with a newer time would hide
    // an edit made in the second the index was written. Whole seconds: never newer than the source.
    const second = Math.floor(found.mtimeMs / 1000);
    fs.utimesSync(index, second, second);
  }
  // Read from the copy: a lock that a killed Git left on the real index must not change the answer.
  const indexTree = treeOfIndex(index);
  git(['add','-A'], { index });
  const workTree = text(['write-tree'], { index });
  return { workTree, hidden: hiddenFiles(trees, workTree), indexTree };
}
function read() {
  const headSha = text(['rev-parse','HEAD']);
  const targetSha = input.target ? text(['rev-parse','--verify',input.target + '^{commit}']) : undefined;
  const trees = input.settles ? ['HEAD^{tree}', ...(targetSha ? [targetSha + '^{tree}'] : [])] : [];
  return {
    headSha, targetSha,
    ...(targetSha ? { targetTree: text(['rev-parse',targetSha + '^{tree}']) } : {}),
    branch: text(['symbolic-ref','--short','-q','HEAD'], { allow: [1] }),
    headTree: text(['rev-parse','HEAD^{tree}']),
    ...readFiles(trees),
    status: git(['status','--porcelain=v1','-z','--untracked-files=all']).stdout,
  };
}

const indexLock = () => path.resolve(text(['rev-parse','--git-path','index'])) + '.lock';
// Paths in the checkout that are not as the close recorded them, and not as Git leaves them when it
// is killed on the way from there to HEAD and to the target.
function unrecorded() {
  const { recorded, headTree, workTree, targetTree } = input;
  const changed = (from, to) => new Set(list(['diff','--no-renames','--name-only','-z',from,to]));
  const known = [headTree, recorded.workTree, ...(targetTree ? [targetTree] : [])];
  const differs = known.map(tree => changed(tree, workTree));
  const odd = [...differs[0]].filter(file => differs.every(files => files.has(file)));
  // Git deletes a file right before it writes the new version, under its index lock. Without that
  // lock, or for a file Git had no reason to write, somebody else deleted it.
  if (odd.length !== 1 || lstat(odd[0]) || !lstat(indexLock())) return odd;
  const indexed = git(['cat-file','-t',recorded.indexTree], { allow: [1,128] }).stdout.trim() === 'tree';
  const rewritten = [...known, ...(indexed ? [recorded.indexTree] : [])].some(tree => changed(headTree, tree).has(odd[0]));
  return rewritten ? [] : odd;
}

const lockFile = token => path.join(gitDir, 'farmslot-close-' + token + '.json');
function processes(args) {
  const listed = cp.spawnSync('ps', [...args,'-o','pid=,pgid=,stat=,lstart='], { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.error) throw listed.error;
  if (listed.status !== 0) throw new Error('ps failed: ' + listed.stderr);
  return listed.stdout.split('\n').map(line => line.trim().split(/\s+/)).filter(row => row.length > 3).map(([pid, group, stat, ...start]) => ({ pid: Number(pid), group: Number(group), zombie: stat.startsWith('Z'), startedAt: Date.parse(start.join(' ') + ' UTC') }));
}
// Complete the moment it exists, and there only once.
function claimLock(token, content) {
  const draft = path.join(gitDir, 'farmslot-close-draft-' + process.pid);
  fs.writeFileSync(draft, JSON.stringify(content));
  try { fs.linkSync(draft, lockFile(token)); return true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; return false; }
  finally { fs.rmSync(draft); }
}
function probe() {
  if (claimLock(input.token, { revoked: true })) return { running: false };
  const lock = JSON.parse(fs.readFileSync(lockFile(input.token), 'utf8'));
  if (lock.revoked) return { running: false };
  // Its own process, or a Git command it left behind. A process that only reuses the number
  // started at another time. ps rounds to seconds.
  const near = 2000, last = lock.startedAt + input.timeoutMs + near;
  const alive = processes(['-ax']).filter(row => !row.zombie && row.group === lock.group && (row.pid === lock.pid ? Math.abs(row.startedAt - lock.startedAt) <= near : row.startedAt >= lock.startedAt - near && row.startedAt <= last));
  if (alive.length) return { running: true, pid: (alive.find(row => row.pid === lock.pid) || alive[0]).pid };
  fs.rmSync(lockFile(input.token));
  return { running: false, pid: lock.pid };
}
function dropFiles(headTree, workTree) {
  const folders = new Set();
  for (const file of list(['diff','--no-renames','--diff-filter=A','--name-only','-z',headTree,workTree])) {
    const stat = lstat(file);
    if (!stat || stat.isDirectory()) continue;
    fs.unlinkSync(file);
    for (let folder = path.dirname(file); folder !== '.'; folder = path.dirname(folder)) folders.add(folder);
  }
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    try { fs.rmdirSync(folder); }
    catch (error) { if (!['ENOTEMPTY','EEXIST','ENOENT','ENOTDIR'].includes(error.code)) throw error; }
  }
  git(['reset','-q','--hard','HEAD']);
  const nested = new Set(list(['diff','--no-renames','--diff-filter=A','--name-only','-z',headTree,workTree]).filter(lstat).map(file => file + '/'));
  const left = list(['status','--porcelain=v1','-z','--untracked-files=all','--no-renames','--ignore-submodules=all']).map(entry => entry.slice(3)).filter(file => !nested.has(file));
  if (left.length) throw new Refused('These files are not in what the close recorded, so they were left alone: ' + left.slice(0, 10).join(', '));
}
// A cleanup killed halfway leaves Git's index lock behind. It is removed once it is old enough to
// prove that nobody holds it. On a busy machine that proof can take several tries.
function waitForIndex() {
  const lock = indexLock(), found = lstat(lock);
  if (!found) return;
  const unlockAt = found.mtimeMs + 31000, until = Math.max(Date.now(), unlockAt) + 40000;
  while (lstat(lock)) {
    if (Date.now() > until) throw new Refused('Another Git command holds ' + lock);
    if (Date.now() >= unlockAt) cp.spawnSync('bash', ['-c',UNLOCK_STALE_INDEX_LOCK], { stdio: 'ignore', timeout: 20000 });
    if (lstat(lock)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}
function settle() {
  const { expect, leave } = input;
  const own = processes(['-p',String(process.pid)])[0];
  if (!claimLock(input.token, { pid: own.pid, group: own.group, startedAt: own.startedAt })) throw new Refused('This close was given up before its cleanup started');
  const day = Date.now() - 24 * 60 * 60 * 1000;
  for (const name of fs.readdirSync(gitDir)) if (name.startsWith('farmslot-close-') && (lstat(path.join(gitDir, name))?.mtimeMs ?? day) < day) fs.rmSync(path.join(gitDir, name), { force: true });
  waitForIndex();
  const now = readFiles(['HEAD^{tree}', ...(leave ? [leave.targetSha + '^{tree}'] : [])]);
  if (text(['rev-parse','HEAD']) !== expect.headSha || now.workTree !== expect.workTree || now.indexTree !== expect.indexTree) throw new Refused('The checkout changed since it was read');
  if (now.hidden.length) throw new Refused('Ignored files would lose their ignore rule: ' + now.hidden.slice(0, 50).join(', '));
  if (leave?.keepAs) {
    const ref = 'refs/heads/' + leave.keepAs, at = text(['rev-parse','--verify','--quiet',ref], { allow: [1] });
    if (at && at !== expect.headSha) throw new Refused('Branch ' + leave.keepAs + ' is at ' + at + ', but this close recorded ' + expect.headSha + '. Nothing was changed. Rename that branch, then close again.');
    if (!at) git(['branch','--no-track',leave.keepAs,expect.headSha]);
  }
  if (input.dropFiles) dropFiles(input.headTree, expect.workTree);
  if (leave) {
    git(['checkout','-q','--no-overwrite-ignore','--detach',leave.targetSha]);
    // Only the commit the close recorded: a repeat finds the branch gone, a moved branch stays.
    const gone = leave.deleteBranch;
    if (gone && text(['rev-parse','--verify','--quiet','refs/heads/' + gone.name], { allow: [1] }) === gone.headSha) git(['branch','-q','-D',gone.name]);
  }
  return {};
}
try { process.stdout.write(JSON.stringify({ read, unrecorded, settle, probe }[input.op]())); }
catch (error) { process.stderr.write(error instanceof Refused ? error.message : error.stack); process.exitCode = 1; }
`;
