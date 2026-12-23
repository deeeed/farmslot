import { isRecord } from '@farmslot/protocol/recipe';

import { withFarmGitConfig } from '../../core/farm-git.js';
import type { RawProjectJson, SlotVars } from '../../core/index.js';
import { readSlotProbe } from '../../core/read-probes.js';
import { shellQuote } from '../../core/tmux.js';
import { slotScaffoldingPaths } from '../../fleet/slot-scaffolding.js';
import { WATCHMAN_COOKIE_PREFIX } from '../../fleet/watchman-cookies.js';

export interface WorkspaceProbe {
  branch: string;
  headSha: string;
  dirtyFingerprint: string;
  dirtyCount: number;
  localDefaultSha: string | null;
  behind: number | null;
  defaultFetchedAt: string | null;
  originKey: string;
  publicationRemote: string;
  publicationRef: string;
  publicationRemoteKey: string;
}

/** One read-only process, including content hashes. No file contents cross the node boundary. */
export function workspaceProbeCommand(
  vars: Pick<SlotVars, 'remoteRepo'>,
  project: RawProjectJson,
  defaultBranch: string,
): string {
  return withFarmGitConfig(`GIT_OPTIONAL_LOCKS=0 python3 - ${shellQuote(vars.remoteRepo)} ${shellQuote(defaultBranch)} ${shellQuote(JSON.stringify(slotScaffoldingPaths(project).owned))} <<'FARMSLOT_WORKSPACE_PROBE'
import datetime,hashlib,json,os,pathlib,shutil,stat,subprocess,sys,tempfile
repo,default,excluded=sys.argv[1],sys.argv[2],json.loads(sys.argv[3])
def git(*args,optional=False,env=None):
 p=subprocess.run(['git','-C',repo,*args],env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
 if p.returncode and not optional: raise RuntimeError('git '+args[0]+' failed')
 return p.stdout if p.returncode==0 else b''
branch=git('symbolic-ref','--quiet','--short','HEAD',optional=True).decode().strip() or 'HEAD'
head=git('rev-parse','--verify','HEAD').decode().strip()
entries=git('status','--porcelain','-z','--untracked-files=all').split(b'\\x00')
digest=hashlib.sha256();count=0;i=0
while i<len(entries):
 entry=entries[i];i+=1
 if not entry: continue
 name=os.fsdecode(entry[3:]);kind=entry[:2]
 if b'R' in kind or b'C' in kind:
  digest.update(entries[i]+b'\\x00');i+=1
 if kind==b'??' and (os.path.basename(name).startswith('${WATCHMAN_COOKIE_PREFIX}') or any(name==x or name.startswith(x+'/') for x in excluded)): continue
 count+=1;digest.update(entry+b'\\x00')
 file=pathlib.Path(repo,name)
 try:
  mode=file.lstat().st_mode;digest.update(str(mode).encode())
  if stat.S_ISLNK(mode): digest.update(os.fsencode(os.readlink(file)))
  elif stat.S_ISREG(mode):
   with file.open('rb') as stream:
    for chunk in iter(lambda:stream.read(1024*1024),b''): digest.update(chunk)
 except FileNotFoundError: digest.update(b'deleted')
digest.update(git('diff','--cached','--binary','--no-ext-diff','--no-textconv'))
# A worktree diff refreshes the index even with GIT_OPTIONAL_LOCKS=0, so it reads a private copy.
# copy2 keeps the mtime that git's racy-clean check compares. --submodule=short: diff.submodule=diff
# would recurse into a submodule's real index.
index=pathlib.Path(os.fsdecode(git('rev-parse','--absolute-git-dir').rstrip(b'\\n')),'index')
with tempfile.TemporaryDirectory() as scratch:
 private=os.path.join(scratch,'index')
 if index.is_file(): shutil.copy2(index,private)
 digest.update(git('diff','--submodule=short','--binary','--no-ext-diff','--no-textconv',env={**os.environ,'GIT_INDEX_FILE':private}))
ref='refs/remotes/origin/'+default
local=git('rev-parse','--verify',ref,optional=True).decode().strip() or None
behind=git('rev-list','--count','HEAD..'+ref,optional=True).decode().strip() if local else ''
fetch=pathlib.Path(git('rev-parse','--git-path','FETCH_HEAD').decode().strip())
if not fetch.is_absolute(): fetch=pathlib.Path(repo,fetch)
fetched=None
if fetch.is_file() and ("branch '"+default+"' of ") in fetch.read_text(errors='replace'):
 fetched=datetime.datetime.fromtimestamp(fetch.stat().st_mtime,datetime.timezone.utc).isoformat()
configuration=git('config','--null','--list').split(b'\\x00')
def config(name):
 values=[entry.split(b'\\n',1)[1] for entry in configuration if entry.split(b'\\n',1)[0]==name.encode() and b'\\n' in entry]
 return values[-1].decode().strip() if values else ''
remote=config('branch.'+branch+'.remote') or 'origin'
merge=config('branch.'+branch+'.merge') or 'refs/heads/'+branch
def authentication_entry(entry):
 key=entry.split(b'\\n',1)[0]
 return key.startswith((b'credential.',b'http.',b'url.')) or key in (b'core.sshcommand',b'ssh.variant') or (key.startswith(b'remote.') and key.endswith((b'.proxy',b'.uploadpack')))
auth=b'\\x00'.join(entry for entry in configuration if authentication_entry(entry))
def remote_key(name): return hashlib.sha256(git('ls-remote','--get-url',name).strip()+b'\\x00'+auth).hexdigest()
origin_key=remote_key('origin')
publication_key=origin_key if remote=='origin' else (remote_key(remote) if remote!='.' else '')
print(json.dumps(dict(branch=branch,headSha=head,dirtyFingerprint=digest.hexdigest(),dirtyCount=count,localDefaultSha=local,behind=int(behind) if behind.isdigit() else None,defaultFetchedAt=fetched,originKey=origin_key,publicationRemote=remote,publicationRef=merge,publicationRemoteKey=publication_key)))
FARMSLOT_WORKSPACE_PROBE`);
}

export async function probeWorkspace(
  vars: SlotVars,
  project: RawProjectJson,
  defaultBranch: string,
  timeoutMs = 5000,
): Promise<WorkspaceProbe> {
  const result = await readSlotProbe(
    vars,
    workspaceProbeCommand(vars, project, defaultBranch),
    timeoutMs > 5000 ? 'workspace-recovery' : 'workspace',
    timeoutMs,
    '/',
  );
  const data: unknown = JSON.parse(result.stdout);
  if (
    !isRecord(data) ||
    ![
      'branch',
      'headSha',
      'dirtyFingerprint',
      'originKey',
      'publicationRemote',
      'publicationRef',
      'publicationRemoteKey',
    ].every((key) => typeof data[key] === 'string') ||
    typeof data.dirtyCount !== 'number' ||
    !(data.behind === null || typeof data.behind === 'number') ||
    !(data.localDefaultSha === null || typeof data.localDefaultSha === 'string') ||
    !(data.defaultFetchedAt === null || typeof data.defaultFetchedAt === 'string')
  )
    throw new Error('Invalid workspace probe result');
  return {
    branch: String(data.branch),
    headSha: String(data.headSha),
    dirtyFingerprint: String(data.dirtyFingerprint),
    dirtyCount: data.dirtyCount,
    originKey: String(data.originKey),
    publicationRemote: String(data.publicationRemote),
    publicationRef: String(data.publicationRef),
    publicationRemoteKey: String(data.publicationRemoteKey),
    localDefaultSha: data.localDefaultSha,
    behind: data.behind,
    defaultFetchedAt: data.defaultFetchedAt,
  };
}
