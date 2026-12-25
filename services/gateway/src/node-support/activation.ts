import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  hasUnsettledRunExecution,
  isActiveListRun,
  resolveRunSlotId,
  type Run,
} from '@farmslot/protocol';
import { legacyRemoteFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { isRecord } from '@farmslot/protocol/recipe';
import { parseRunRecordFile } from '@farmslot/run-bundle';
import { expandFixturePath } from '@farmslot/slot-config';

import {
  loadMachineSlots,
  loadProjectVars,
  loadSlotVars,
  readSlotPools,
  type SlotVars,
} from '../core/config.js';
import { shellQuote } from '../core/tmux.js';
import { farmPathsForSlot } from '../fleet/farm-paths.js';
import { nodeSupportHashPath } from '../runners/runner-observability.js';

import {
  NODE_SUPPORT_INVENTORY_PYTHON,
  NODE_SUPPORT_INVENTORY_STALE_EXIT,
  type NodeSupportInventory,
} from './node-inventory.js';
import {
  isHistoricalRun,
  referencedNodeSupportHashes,
  scanNodeSupportHashes,
} from './support-hash-scan.js';

export interface NodeSupportRetentionReferences {
  selectionPaths: string[];
  runHashes: string[];
  activeRuns?: ActiveRunSupportReferences[];
  endedRunIds?: string[];
  runInventory?: RunSupportInventory;
  /**
   * Set when the hashes and run ids above are limited to what the node listed. The node refuses
   * the activation, before changing anything, if it holds a bundle or run journal not named here.
   */
  nodeInventory?: NodeSupportInventory;
}

export interface RunSupportInventory {
  generation: string;
  capturedThrough: string;
  scope: string;
  runIds: string[];
}

export interface ActiveRunSupportReferences {
  runId: string;
  paths: string[];
  /** A settled but replayable run: keep its recorded references, and capture them only if none exist. */
  freeze?: boolean;
}

export const NODE_SUPPORT_COMMAND_CACHE_MS = 10 * 60_000;
// Covers the cache window plus bounded delivery; running commands also hold a read lock.
export const NODE_SUPPORT_READER_RETAIN_MS = 2 * NODE_SUPPORT_COMMAND_CACHE_MS;

/**
 * A failed run stays replayable until archived, so its references stay retained. Unsettled runs
 * are rescanned; a settled one is frozen at its recorded references, so a released failure does
 * not acquire the bundles of later runs on its slot.
 */
function retainsNodeSupport(run: Run): boolean {
  return !run.archivedAt && isActiveListRun(run);
}

/**
 * One-shot activators do not have the gateway's run store loaded in memory. A gateway passes its
 * live run ids: their records win over disk, so their files are not read.
 */
export async function persistedNodeSupportRuns(
  directory: string,
  liveRunIds: ReadonlySet<string> = new Set(),
): Promise<Run[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  const runs: Run[] = [];
  for (const name of names.filter((name) => name.endsWith('.json'))) {
    if (liveRunIds.has(name.slice(0, -'.json'.length))) continue;
    let content: string;
    try {
      content = await readFile(path.join(directory, name), 'utf8');
    } catch (error) {
      // Archiving can remove a run after the directory inventory. It retains no bundle here.
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }
    // Corrupt records have unknown references, so pruning must still fail closed.
    const record: unknown = JSON.parse(content);
    if (!isRecord(record)) throw new Error(`Unreadable node-support run references: ${name}`);
    if (isHistoricalRun(record)) continue;
    const run = parseRunRecordFile(name, content);
    // Other stores (for example runtime-capabilities) share the run directory.
    if (run) runs.push(run);
    else if (typeof record.id === 'string' && name === `${record.id}.json`)
      throw new Error(`Unreadable node-support run references: ${name}`);
  }
  return runs;
}

const execFileAsync = promisify(execFile);

/** Fence snapshots across gateway and one-shot processes, including restarts. */
async function nextInventoryGeneration(directory: string): Promise<string> {
  const script = `import fcntl,os,sys
from pathlib import Path
root=Path(sys.argv[1]);root.mkdir(parents=True,exist_ok=True)
with (root/'.node-support-inventory.lock').open('a') as lock:
 fcntl.flock(lock,fcntl.LOCK_EX)
 counter=root/'.node-support-inventory-generation'
 generation=int(counter.read_text())+1 if counter.exists() else 1
 temporary=counter.with_name(counter.name+'.'+str(os.getpid())+'.tmp')
 with temporary.open('w') as output:
  output.write(str(generation));output.flush();os.fsync(output.fileno())
 os.replace(temporary,counter)
 directory=os.open(root,os.O_RDONLY)
 try:os.fsync(directory)
 finally:os.close(directory)
 print(generation)
`;
  const { stdout } = await execFileAsync('python3', ['-c', script, directory], { timeout: 30_000 });
  const generation = stdout.trim();
  if (!/^[1-9][0-9]*$/.test(generation)) throw new Error('Invalid support inventory generation');
  return generation;
}

/**
 * With the node's inventory, only references that can match something on that node are returned.
 * Without one (unread, unparsable or stale), all of them are.
 */
export async function nodeSupportRetentionReferences(
  vars: SlotVars,
  nodeInventory?: NodeSupportInventory,
): Promise<NodeSupportRetentionReferences> {
  // Transport probes import this module while runner observability is initializing.
  // Read the run store only for an activation, after that import graph has settled.
  const { getAllRuns, runsDirectory, getArchivedRuns } = await import('../runs/store.js');
  const generation = await nextInventoryGeneration(runsDirectory());
  const archived = await getArchivedRuns();
  // Loaded records win over disk while their latest status is being persisted. Live runs are
  // taken before the disk read (their files are skipped) and after it (runs created meanwhile).
  const live = getAllRuns();
  const persisted = await persistedNodeSupportRuns(
    runsDirectory(),
    new Set(live.map((run) => run.id)),
  );
  // Scanned in slices before the second snapshot; the call at the end rescans what changed since.
  const supportRoot = farmPathsForSlot(vars).code.support;
  const scannedAt = await scanNodeSupportHashes([...persisted, ...live], supportRoot);
  const runs = [
    ...new Map(
      [...archived, ...persisted, ...live, ...getAllRuns()].map((run) => [run.id, run]),
    ).values(),
  ].filter((run) => !isHistoricalRun(run));
  const selectionPaths = [];
  const activeRuns: ActiveRunSupportReferences[] = [];
  const machineSlots = await loadMachineSlots(vars.machine);
  // One pool read for every slot: each read stats the pool directory and every pool file.
  const pools = readSlotPools();
  for (const slot of machineSlots) {
    // Disabled slots retain their selection too. An unreadable config refuses
    // pruning instead of guessing that the slot holds no bundle.
    const selected = await loadSlotVars(slot.id, pools);
    const project = await loadProjectVars(selected.projectName);
    const selection = nodeSupportHashPath(selected.remoteRepo, project.runtimeDir);
    selectionPaths.push(selection);
    for (const run of runs) {
      if (!retainsNodeSupport(run) || resolveRunSlotId(run) !== slot.id) continue;
      const paths = [selection];
      const fixtures = project.projectJson.fixtures;
      if (isRecord(fixtures)) {
        for (const group of [fixtures.templates, fixtures.directories]) {
          if (!Array.isArray(group)) continue;
          for (const fixture of group) {
            if (!isRecord(fixture) || typeof fixture.dst !== 'string') continue;
            const destination = expandFixturePath(fixture.dst, selected, project, {
              domain: run.domain ?? selected.domain ?? '',
            });
            if (/\{\{[^}]+\}\}/.test(destination))
              throw new Error(`Cannot inspect active fixture destination on ${slot.id}`);
            paths.push(
              path.posix.isAbsolute(destination) || destination.startsWith('~/')
                ? destination
                : path.posix.join(selected.remoteRepo, destination),
            );
          }
        }
      }
      activeRuns.push({
        runId: run.id,
        paths: [...new Set(paths)],
        // A capture can be missing (an activation without inventory): take it once, never again.
        ...(hasUnsettledRunExecution(run) ? {} : { freeze: true }),
      });
    }
  }
  // A run journalled by this activation is judged against the same lists as the ones listed.
  const journalled = nodeInventory && [
    ...new Set([...nodeInventory.runIds, ...activeRuns.map((run) => run.runId)]),
  ];
  const journalledIds = new Set(journalled);
  const sentRunIds = (selected: readonly Run[]) =>
    selected.map((run) => run.id).filter((id) => !journalled || journalledIds.has(id));
  return {
    selectionPaths,
    activeRuns,
    ...(nodeInventory && journalled
      ? { nodeInventory: { bundles: nodeInventory.bundles, runIds: journalled } }
      : {}),
    runInventory: {
      generation,
      capturedThrough: await nextInventoryGeneration(runsDirectory()),
      scope: createHash('sha256')
        .update(hostname())
        .update('\0')
        .update(runsDirectory())
        .digest('hex'),
      runIds: sentRunIds(runs),
    },
    endedRunIds: sentRunIds(runs.filter((run) => !retainsNodeSupport(run))),
    runHashes: referencedNodeSupportHashes(runs, supportRoot, {
      now: scannedAt,
      among: nodeInventory?.bundles,
    }),
  };
}

export interface NodeSupportActivationParams {
  supportDir: string;
  supportHash: string;
  selectionPath?: string;
  /** Where the node mounts external volumes; defaults to /Volumes on macOS, none elsewhere. */
  volumesRoot?: string;
  readerTtlMs?: number;
  /** Unknown inventory permits selection, but cannot authorize any pruning. */
  references: NodeSupportRetentionReferences | null;
  publishCommand?: string;
  verifyCommand: string;
}

/** Publish, verify, select and prune under one node-owned lock, including other gateways. */
export function buildNodeSupportActivationCommand(params: NodeSupportActivationParams): string {
  const payload = {
    ...params,
    supportRoot: path.posix.dirname(params.supportDir),
    legacySupportSuffix: legacyRemoteFarmPaths().code.support.slice(1),
  };
  const script = `import fcntl,hashlib,json,os,re,shutil,subprocess,sys,time,traceback
from pathlib import Path
# Logs show stderr's first line: lead with the exception, then its traceback.
def report(kind,error,trace):sys.stderr.write(kind.__name__+': '+str(error)+'\\n');traceback.print_exception(kind,error,trace)
sys.excepthook=report
${NODE_SUPPORT_INVENTORY_PYTHON}d=json.load(sys.stdin);root=Path(d['supportRoot']);root.mkdir(parents=True,exist_ok=True)
assert not root.is_symlink()
with (root/'.activation.lock').open('a') as lock:
 end=time.monotonic()+30
 while True:
  try:
   fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB);break
  except BlockingIOError:
   if time.monotonic()>=end:raise TimeoutError('Node support activation lock timeout')
   time.sleep(.05)
 known=(d['references'] or {}).get('nodeInventory')
 if known is not None:
  # The references cover only what the node listed. Nothing has changed yet: ask for all of them.
  try:
   bundles,journalled=support_inventory(root)
   stale=set(bundles)-set(known['bundles'])-{d['supportHash']} or set(journalled)-set(known['runIds'])
  except (OSError,ValueError,KeyError,TypeError):stale=True # The full activation reports it.
  if stale:sys.exit(${NODE_SUPPORT_INVENTORY_STALE_EXIT})
 if d.get('publishCommand'):subprocess.run(['/bin/sh'],input=d['publishCommand'],text=True,check=True)
 target=Path(d['supportDir'])
 if not target.is_dir():sys.exit(75)
 assert json.loads((target/'manifest.json').read_text())['hash']==d['supportHash']
 subprocess.run(['/bin/sh'],input=d['verifyCommand'],text=True,check=True)
 readers=root/'.readers';readers.mkdir(exist_ok=True)
 if d.get('readerTtlMs'):
  lease=readers/(d['supportHash']+'.json')
  previous=json.loads(lease.read_text())['expiresAt'] if lease.exists() else 0
  temporary=lease.with_name(lease.name+'.'+str(os.getpid())+'.tmp')
  temporary.write_text(json.dumps({'expiresAt':max(previous,time.time()+d['readerTtlMs']/1000)}));os.replace(temporary,lease)
  print(json.dumps({'reader':d['supportHash']}));sys.exit(0)
 def select():
  selection=Path(d['selectionPath']).expanduser()
  # An absent volume, or the directory one left behind, is not a place to write: name it instead.
  mounts=d.get('volumesRoot') or ('/Volumes' if sys.platform=='darwin' else None)
  if mounts and os.path.isdir(mounts):
   parent=Path(os.path.realpath(selection.parent))
   # Compare directories, not spellings: /volumes is /Volumes on a case-insensitive disk.
   for volume in (parent,*parent.parents):
    if volume!=volume.parent and volume.parent.exists() and os.path.samefile(volume.parent,mounts) and not os.path.ismount(volume):
     sys.exit('repo volume not mounted: '+str(Path(mounts)/volume.name))
  selection.parent.mkdir(parents=True,exist_ok=True)
  temporary=selection.with_name(selection.name+'.'+str(os.getpid())+'.tmp')
  try:
   temporary.write_text(d['supportHash']+'\\n');os.chmod(temporary,0o644);os.replace(temporary,selection)
  finally:
   temporary.unlink(missing_ok=True)
 if d['references'] is None:
  select();print(json.dumps({'selected':d['supportHash'],'removed':[]}));sys.exit(0)
 keep=set(d['references']['runHashes']);keep.add(d['supportHash'])
 active=root/'.active-run-references';active.mkdir(exist_ok=True)
 inventory=d['references'].get('runInventory',{})
 pattern=re.compile(b'(?:'+re.escape(os.fsencode(root))+b'|'+re.escape(os.fsencode(d['legacySupportSuffix']))+rb')/([a-f0-9]{64})(?=$|[\\s/"\\x27\\x5c])')
 def inspect(reference,hashes):
  try:
   if reference.is_symlink():
    hashes.update(m.decode() for m in pattern.findall(os.fsencode(os.readlink(reference))));return
   if reference.is_dir():
    for child in reference.iterdir():inspect(child,hashes)
    return
   if not reference.is_file():return
   with reference.open('rb') as source:
    tail=b''
    while True:
     chunk=source.read(65536)
     if not chunk:break
     data=tail+chunk
     hashes.update(m.decode() for m in pattern.findall(data))
     if re.fullmatch(rb'[a-f0-9]{64}',data.strip()):hashes.add(data.strip().decode())
     tail=data[-256:]
  except FileNotFoundError:
   return # A fixture may be replaced during sync; prior observations remain retained.
 for run in d['references'].get('activeRuns',[]):
  name=hashlib.sha256(run['runId'].encode()).hexdigest()+'.json'
  record=active/name
  previous=json.loads(record.read_text()) if record.exists() else {}
  if run.get('freeze') and previous:keep.update(previous.get('hashes',[]));continue
  hashes=set(previous.get('hashes',[]))
  generation=int(inventory.get('capturedThrough','0'))
  if previous.get('scope')==inventory.get('scope'):generation=max(generation,int(previous.get('generation','0')))
  for reference in run['paths']:inspect(Path(reference).expanduser(),hashes)
  if any(not re.fullmatch('[a-f0-9]{64}',value) for value in hashes):raise ValueError('Invalid active support reference')
  temporary=record.with_name(record.name+'.'+str(os.getpid())+'.tmp')
  temporary.write_text(json.dumps({'runId':run['runId'],'hashes':sorted(hashes),'scope':inventory.get('scope'),'generation':str(generation)}));os.replace(temporary,record)
  keep.update(hashes)
 # Absence from another caller's inventory is not evidence that a run ended.
 for record in active.glob('*.json'):
  saved=json.loads(record.read_text())
  same=inventory.get('scope') and saved.get('scope')==inventory['scope']
  newer=same and int(inventory['generation'])>int(saved.get('generation','0'))
  ended=saved['runId'] in d['references'].get('endedRunIds',[])
  deleted=same and saved['runId'] not in inventory['runIds']
  if (ended or deleted) and (newer or not saved.get('scope')):record.unlink()
  else:keep.update(saved['hashes'])
 for lease in readers.glob('*.json'):
  if not re.fullmatch(r'[a-f0-9]{64}\\.json',lease.name):continue
  if json.loads(lease.read_text())['expiresAt']>time.time():keep.add(lease.stem)
  else:lease.unlink()
 paths=set(d['references']['selectionPaths']);paths.add(d['selectionPath'])
 # Read every pointer before changing anything. Unknown selection is not absence.
 for name in paths:
  try:value=Path(name).expanduser().read_text().strip()
  except FileNotFoundError:continue
  if not re.fullmatch('[a-f0-9]{64}',value):raise ValueError('Invalid node support selection: '+name)
  if name!=d['selectionPath']:keep.add(value)
 select()
 removed=[]
 for bundle in root.iterdir():
  if not re.fullmatch('[a-f0-9]{64}',bundle.name) or not bundle.is_dir() or bundle.is_symlink():continue
  if known is not None and bundle.name not in known['bundles']:continue # Its references are unknown.
  if bundle.name in keep or (root/'.locks'/(bundle.name+'.lock')).exists():continue
  shutil.rmtree(bundle);removed.append(bundle.name)
 print(json.dumps({'selected':d['supportHash'],'removed':removed}))
`;
  return `: farmslot-node-support-activate\npython3 -c ${shellQuote(script)} <<'FARMSLOT_NODE_SUPPORT_PAYLOAD'\n${JSON.stringify(payload)}\nFARMSLOT_NODE_SUPPORT_PAYLOAD`;
}

/** A cached read keeps its files through execution, even if its cache lease expires meanwhile. */
export function wrapNodeSupportReadCommand(command: string, supportDir: string): string {
  const script = `import fcntl,json,os,signal,subprocess,sys
from pathlib import Path
d=json.loads(sys.argv[1]);bundle=Path(d['supportDir'])
with (bundle.parent/'.activation.lock').open('a') as lock:
 fcntl.flock(lock,fcntl.LOCK_SH)
 if not bundle.is_dir():raise RuntimeError('Read-only node support bundle is unavailable')
 shell=sys.argv[2]
 flags={'zsh':['-f'],'bash':['--noprofile','--norc']}.get(Path(shell).name,[])
 result=subprocess.run([shell,*flags,'-c',d['command']])
 if result.returncode<0:
  if -result.returncode!=signal.SIGKILL:signal.signal(-result.returncode,signal.SIG_DFL)
  os.kill(os.getpid(),-result.returncode)
 sys.exit(result.returncode)
`;
  return `python3 -c ${shellQuote(script)} ${shellQuote(JSON.stringify({ command, supportDir }))} "$0"`;
}
