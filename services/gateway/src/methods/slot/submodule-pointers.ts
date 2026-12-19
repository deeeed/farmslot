import { isRecord } from '@farmslot/protocol/recipe';

import { withFarmGitConfig } from '../../core/farm-git.js';
import { execOnSlot, type SlotVars } from '../../core/index.js';
import { shellQuote } from '../../core/tmux.js';

/** A submodule still at an older published commit, with nothing local in it. */
export interface MovedSubmodulePointer {
  path: string;
  from: string;
  to: string;
}

const SUBMODULE_SYNC_TIMEOUT_MS = 120_000;

/**
 * `git reset --hard` moves the recorded submodule commits but leaves each submodule where it was,
 * so a clean checkout reads as changed. A moved pointer holds no work when the submodule has no
 * staged, modified or untracked file and its commit is published: the project's default branch
 * recorded it at that path, or one of the submodule's remote refs contains it. Anything else is
 * left for the caller to count as local work.
 *
 * One node command. With `sync`, each such submodule is checked out at its recorded commit.
 */
export function submodulePointerCommand(
  vars: Pick<SlotVars, 'remoteRepo'>,
  defaultBranch: string,
  sync: boolean,
): string {
  return withFarmGitConfig(`GIT_OPTIONAL_LOCKS=0 python3 - ${shellQuote(vars.remoteRepo)} ${shellQuote(defaultBranch)} ${sync ? 'sync' : 'read'} <<'FARMSLOT_SUBMODULE_POINTERS'
import json,os,subprocess,sys
repo,default,mode=sys.argv[1:4]
def run(cwd,*args):
 return subprocess.run(['git','-c','core.hooksPath=/dev/null','-C',cwd,*args],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
def git(cwd,*args):
 p=run(cwd,*args)
 if p.returncode: raise RuntimeError('git '+args[0]+' failed: '+p.stderr.decode(errors='replace').strip()[-300:])
 return p.stdout.decode(errors='surrogateescape')
moved=[]
if os.path.exists(os.path.join(repo,'.gitmodules')):
 for entry in git(repo,'status','--porcelain=v2','-z','--untracked-files=all').split(chr(0)):
  # Only an unstaged commit change (SC..): no staged pointer, modified or untracked file inside.
  if not entry.startswith('1 .M SC.. '): continue
  fields=entry.split(' ',8);want=fields[7];name=fields[8]
  if fields[6]!=want: continue
  module=os.path.join(repo,name);have=git(module,'rev-parse','--verify','HEAD').strip()
  recorded=run(repo,'log','-1','--format=%H','--find-object='+have,'refs/remotes/origin/'+default,'--',name)
  published=recorded.returncode==0 and recorded.stdout.strip()
  if not published: published=git(module,'for-each-ref','--count=1','--contains='+have,'refs/remotes').strip()
  if published: moved.append(dict(path=name,to=want,**{'from':have}))
if mode=='sync':
 for item in moved:
  git(repo,'submodule','update','--init','--checkout','--',item['path'])
  if git(os.path.join(repo,item['path']),'rev-parse','--verify','HEAD').strip()!=item['to']: raise RuntimeError('Submodule '+item['path']+' did not reach its recorded commit')
print(json.dumps(moved))
FARMSLOT_SUBMODULE_POINTERS`);
}

function isMovedPointer(value: unknown): value is MovedSubmodulePointer {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    typeof value.from === 'string' &&
    typeof value.to === 'string'
  );
}

async function submodulePointers(
  vars: SlotVars,
  defaultBranch: string,
  sync: boolean,
): Promise<MovedSubmodulePointer[]> {
  const result = await execOnSlot(vars, submodulePointerCommand(vars, defaultBranch, sync), {
    cwd: '/',
    timeout: SUBMODULE_SYNC_TIMEOUT_MS,
    noRetry: true,
  });
  if (result.exitCode !== 0)
    throw new Error(
      `Submodule ${sync ? 'sync' : 'check'} failed on ${vars.slotId}: ${(result.stderr || result.stdout).trim().split('\n').at(-1)}`,
    );
  const data: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(data) || !data.every(isMovedPointer))
    throw new Error('Invalid submodule pointer result');
  return data;
}

/** The submodules whose moved pointer is the only thing that differs. Read-only. */
export const readMovedSubmodulePointers = (vars: SlotVars, defaultBranch: string) =>
  submodulePointers(vars, defaultBranch, false);

/**
 * After a reset of a slot the caller owns, check those submodules out at the commit the project
 * records, report each one, and let the caller take in the checkout's new identity.
 */
export async function syncMovedSubmodulePointers(
  vars: SlotVars,
  defaultBranch: string,
  advanceIdentity: () => Promise<void>,
  output: (name: string, detail: string) => void,
): Promise<void> {
  const synced = await submodulePointers(vars, defaultBranch, true);
  if (synced.length) await advanceIdentity();
  for (const { path, to } of synced) output('submodule', `${path} at ${to.slice(0, 12)}`);
}
