/** Shared OS identity checks for the allocator and its gated Git supervisor.
 * Uses the same ps start-identity/group approach as native/process-tree.ts.
 * Embedded because a remote exec node need not have gateway source installed.
 */
export const PROCESS_SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync, spawn} = require('node:child_process');
function census() {
  const probe = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='], {encoding:'utf8', timeout:5000, maxBuffer:16*1024*1024, stdio:['ignore','pipe','pipe']});
  if (probe.error || probe.status !== 0) throw probe.error || new Error('Process census failed: ' + probe.stderr);
  const output = probe.stdout;
  const records = new Map();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (match && Number(match[1]) !== probe.pid && !match[4].startsWith('Z')) records.set(Number(match[1]), {pid:Number(match[1]), parent:Number(match[2]), group:Number(match[3]), start:match[5].trim()});
  }
  return records;
}
function liveCommandLines() {
  const probe = spawnSync('ps', ['-axo', 'pid=,stat=,args='], {encoding:'utf8', timeout:5000, maxBuffer:16*1024*1024, stdio:['ignore','pipe','pipe']});
  if (probe.error || probe.status !== 0) throw probe.error || new Error('Process command census failed: ' + probe.stderr);
  const lines = [];
  for (const line of probe.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || pid === probe.pid || match[2].startsWith('Z')) continue;
    lines.push(match[3]);
  }
  return lines;
}
function hasLiveOperationProcess(operationId, commands = liveCommandLines()) {
  return commands.some((args) => args.includes(operationId));
}
function matches(actual, expected) { return actual && expected && actual.pid === expected.pid && actual.start === expected.start && actual.group === expected.group; }
function directory(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive:true, mode:0o700});
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Workspace directory is not owned: ' + dir);
}
function excludeFromSpotlight(dir) {
  if (process.platform !== 'darwin' || !dir) return;
  const normalized = path.resolve(dir);
  let stat;
  try {
    stat = fs.lstatSync(normalized);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
  } catch { return; }
  const parent = path.dirname(normalized);
  if (parent === normalized) return;
  try {
    if (fs.statSync(parent).dev !== stat.dev) return;
  } catch { return; }
  let current = normalized;
  let previous = '';
  while (current !== previous) {
    try {
      fs.lstatSync(path.join(current, '.git'));
      return;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return;
    }
    previous = current;
    current = path.dirname(current);
  }
  try {
    const fd = fs.openSync(
      path.join(normalized, '.metadata_never_index'),
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      0o644,
    );
    fs.closeSync(fd);
  } catch { return; }
}
function workspaceRootDirectory(root) {
  directory(root);
  excludeFromSpotlight(root);
  const parent = path.dirname(root);
  if (path.basename(parent) === 'review-workspaces') excludeFromSpotlight(parent);
}
function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function write(file, value) {
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
  syncDirectory(path.dirname(file));
}
function read(file) {
  if (!fs.existsSync(file)) return undefined;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid workspace identity file: ' + file);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function signal(owner, kind) {
  if (!matches(census().get(owner.pid), owner)) return;
  try { process.kill(owner.pid, kind); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function stopGroup(supervisor, gitIdentity) {
  let snapshot = census();
  const members = [...snapshot.values()].filter((record) => record.group === supervisor.pid);
  if (!members.length) return;
  if (!members.some((record) => matches(record, supervisor) || matches(record, gitIdentity)))
    throw new Error('Git process group ownership is unconfirmed');
  // A matching supervisor or gated Git identity proves this is the recorded group.
  // Stop that group before the final census, preventing further child creation.
  try { process.kill(-supervisor.pid, 'SIGSTOP'); }
  catch (error) { if (error.code === 'ESRCH' && ![...census().values()].some((record) => record.group === supervisor.pid)) return; throw error; }
  snapshot = census();
  if (![...snapshot.values()].some((record) => record.group === supervisor.pid && (matches(record, supervisor) || matches(record, gitIdentity))))
    throw new Error('Git process group identity changed before termination');
  process.kill(-supervisor.pid, 'SIGKILL');
  const deadline = Date.now() + 5000;
  while ([...census().values()].some((record) => record.group === supervisor.pid)) {
    if (Date.now() >= deadline) throw new Error('Owned Git processes did not stop');
    await delay(25);
  }
}
`;

export const GIT_SUPERVISOR_SCRIPT =
  PROCESS_SCRIPT +
  String.raw`
const request = JSON.parse(process.argv[1]);
const supervisor = census().get(process.pid);
if (!supervisor || supervisor.group !== process.pid) throw new Error('Git supervisor has no isolated process group');
write(path.join(request.directory, 'supervisor.json'), supervisor);
let released = false;
process.on('disconnect', () => { if (!released) process.exit(1); });
process.on('message', async (message) => {
  if (released || message?.type !== 'start') return;
  released = true;
  try {
    // The shell cannot execute Git until its identity is durable. EOF fails closed.
    const git = spawn('bash', ['-c', 'IFS= read -r gate || exit 75; exec "$@"', 'workspace-command', request.executable, ...request.args], {
      env:message.environment, stdio:['pipe','inherit','inherit'],
    });
    const completion = new Promise((resolve, reject) => {git.once('error', reject); git.once('exit', (code, signal) => resolve({code,signal}));});
    if (!git.pid) throw new Error('Git gate did not obtain a PID');
    const gitIdentity = census().get(git.pid);
    if (!gitIdentity || gitIdentity.group !== supervisor.pid) throw new Error('Git gate escaped its supervisor group');
    write(path.join(request.directory, 'git.json'), gitIdentity);
    git.stdin.end('start\n');
    const timeout = setTimeout(() => { process.stderr.write('Git command exceeded its execution deadline'); process.exit(1); }, 240000);
    const result = await completion;
    clearTimeout(timeout);
    // Git may exit before helpers. The surviving supervisor anchors their group.
    const deadline = Date.now() + 5000;
    while (true) {
      const members = [...census().values()].filter((record) => record.group === supervisor.pid && record.pid !== process.pid);
      if (!members.length) break;
      for (const member of members) signal(member, 'SIGKILL');
      if (Date.now() >= deadline) throw new Error('Git helpers remain alive after command exit');
      await delay(25);
    }
    write(path.join(request.directory, 'result.json'), {...result, stopped:true});
    process.exit(result.code === 0 ? 0 : 1);
  } catch (error) {
    process.stderr.write(error.message);
    // Leave identity records intact. The operation owner/recovery stops this group.
    process.exit(1);
  }
});
process.send('ready');
`;
