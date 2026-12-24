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
 * Renames every checkout or none, then repairs worktree links; a failed repair renames them back.
 * A rename cannot copy or delete: it fails across volumes. Each source is reached from the
 * repository one directory at a time without following links, so a parent replaced by a link after
 * the inspection cannot lead outside.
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
 done=[]
 try:
  for item,parent,name in plan:
   target=os.path.join(root,item['to'])
   os.makedirs(os.path.dirname(target),exist_ok=True)
   os.rename(name,target,src_dir_fd=parent)
   done.append((parent,name,target))
  repair(batch['repairs'])
 except BaseException:
  for parent,name,target in reversed(done): os.rename(target,name,dst_dir_fd=parent)
  if done: repair(batch['undo'])
  raise
 with open(os.path.join(root,'RETAINED.tsv'),'w') as file:
  for item,_,_ in plan: file.write(item['path']+'\t'+os.path.join(root,item['to'])+'\n')
try: move()
except subprocess.CalledProcessError as error: sys.exit('worktree links could not be repaired: '+error.stderr.decode(errors='replace').strip()[-300:])
except (OSError,RuntimeError) as error: sys.exit(str(error))
`;

export function checkoutMoveCommand(
  batch: CheckoutMoveBatch & { undo: CheckoutMoveBatch['repairs'] },
): string {
  return `cd / && python3 -c ${shellQuote(MOVE_PROGRAM.trim())} ${shellQuote(JSON.stringify(batch))}`;
}
