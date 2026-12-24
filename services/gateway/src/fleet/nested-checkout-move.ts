import { shellQuote } from '../core/tmux.js';

export interface CheckoutMove {
  /** Real path of the checkout, relative to the real slot repository. */
  from: string;
  /** Path the retention list names; differs from `from` only under a link inside the repository. */
  path: string;
  /** Destination below the batch's directory. */
  to: string;
  /** The directory inspected: another one at this path is not moved. */
  inode: string;
}

export interface CheckoutMoveBatch {
  repo: string;
  retainedDir: string;
  moves: CheckoutMove[];
  /** `git worktree repair` runs in `at` for the worktrees in `trees` that exist. */
  repairs: Array<{ at: string; trees: string[] }>;
  manifest?: object;
}

/**
 * Renames every checkout or none, repairs worktree links, then publishes the retention list; any
 * failure renames them back. One whose place was taken meanwhile stays retained, listed and named.
 * A rename cannot copy or delete: it fails across volumes. Each source is reached from the
 * repository one directory at a time without following links, so a parent replaced by a link after
 * the inspection cannot lead outside; what a rename moved is checked to be what was inspected.
 */
const MOVE_PROGRAM = String.raw`
import json,os,subprocess,sys
batch=json.loads(sys.argv[1])
root=batch['retainedDir']
FOLDER=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
def descend(top,relative):
 current=os.open(top,FOLDER)
 for part in relative.split('/')[:-1]:
  parent=current
  try: current=os.open(part,FOLDER,dir_fd=parent)
  finally: os.close(parent)
 return current
def existing(target):
 while not os.path.lexists(target): target=os.path.dirname(target)
 return target
def repair(jobs):
 for job in jobs:
  trees=[tree for tree in job['trees'] if os.path.isdir(tree)]
  if trees: subprocess.run(['git','-C',job['at'],'worktree','repair',*trees],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
def reason(error): return 'worktree links could not be repaired: '+error.stderr.decode(errors='replace').strip()[-300:]
def move():
 volume=os.stat(existing(root)).st_dev
 plan=[]
 for item in batch['moves']:
  parent=descend(batch['repo'],item['from'])
  name=os.path.basename(item['from'])
  found=os.stat(name,dir_fd=parent,follow_symlinks=False)
  if str(found.st_ino)!=item['inode']: raise RuntimeError(item['path']+' changed since it was inspected')
  if found.st_dev!=volume: raise RuntimeError(root+' is not on the volume of '+item['path'])
  plan.append((item,parent,name))
 os.makedirs(root,0o700)
 if 'manifest' in batch:
  with open(os.path.join(root,'manifest.json'),'w') as file: json.dump(batch['manifest'],file,indent=2)
 listed=os.path.join(root,'RETAINED.tsv')
 def receipt(items):
  with open(listed+'.part','w') as file:
   for item in items: file.write(item['path']+'\t'+os.path.join(root,item['to'])+'\n')
 receipt([item for item,_,_ in plan])
 done=[]
 try:
  for item,parent,name in plan:
   target=os.path.join(root,item['to'])
   os.makedirs(os.path.dirname(target),exist_ok=True)
   os.rename(name,target,src_dir_fd=parent)
   done.append((item,parent,name,target))
   if str(os.lstat(target).st_ino)!=item['inode']: raise RuntimeError(item['path']+' was replaced while it was moved')
  repair(batch['repairs'])
  os.rename(listed+'.part',listed)
 except BaseException as error:
  stuck=[]
  for item,parent,name,target in reversed(done):
   try: os.rename(target,name,dst_dir_fd=parent)
   except OSError: stuck.append(item)
  problems=[str(error) if not isinstance(error,subprocess.CalledProcessError) else reason(error)]
  for job in batch['undo'] if done else []:
   try: repair([job])
   except (OSError,subprocess.CalledProcessError) as failed: problems.append(job['at']+': '+(reason(failed) if isinstance(failed,subprocess.CalledProcessError) else str(failed)))
  if stuck:
   problems.append('its place was taken, so it stays retained: '+', '.join(os.path.join(root,item['to']) for item in stuck))
   receipt(stuck)
   os.rename(listed+'.part',listed)
  raise RuntimeError('; '.join(problems)) from error
try: move()
except (OSError,RuntimeError) as error: sys.exit(str(error))
`;

export function checkoutMoveCommand(
  batch: CheckoutMoveBatch & { undo: CheckoutMoveBatch['repairs'] },
): string {
  return `cd / && python3 -c ${shellQuote(MOVE_PROGRAM.trim())} ${shellQuote(JSON.stringify(batch))}`;
}
