import type { TmuxWorkerEndSessionParams } from '@farmslot/protocol';

/** Execute on the owning node. The tmux queue checks identity immediately before ending the session. */
export function endTmuxSessionArgv(params: TmuxWorkerEndSessionParams): string[] {
  const { worker, expectedPid } = params;
  if (
    !worker?.nodeId ||
    !worker.session ||
    !/^%\d+$/.test(worker.paneId ?? '') ||
    !Number.isSafeInteger(expectedPid) ||
    expectedPid < 1
  )
    throw new Error('Ending a session requires its current pane ID and process ID');
  const script = String.raw`
const cp=require('node:child_process');
const {worker,expectedPid}=JSON.parse(process.argv[1]);
const tmux=args=>{const r=cp.spawnSync('tmux',args,{encoding:'utf8'});if(r.error)throw r.error;if(r.status!==0)throw Error(r.stderr||'Tmux operation failed');return r.stdout.trimEnd();};
// Must equal TMUX_FIELD_SEPARATOR in core/tmux-fields.ts: this snippet runs in
// its own node process and cannot import it, so the literal is repeated here.
const SEP='<<FARMSLOT_TMUX_FIELD>>';
const [pid,sessionId,...name]=tmux(['display-message','-p','-t',worker.paneId,'#{pane_pid}'+SEP+'#{session_id}'+SEP+'#{session_name}']).split(SEP);
if(Number(pid)!==expectedPid||name.join(SEP)!==worker.session||!/^\$\d+$/.test(sessionId))throw Error('Session changed; refresh before ending it');
const condition='#{&&:#{==:#{pane_pid},'+expectedPid+'},#{==:#{session_id},'+sessionId+'}}';
const result=tmux(['if-shell','-F','-t',worker.paneId,condition,"kill-session -t '"+sessionId+"'",'display-message -p session-changed']);
if(result)throw Error('Session changed; refresh before ending it');
process.stdout.write(JSON.stringify({ok:true}));
`;
  return ['node', '-e', script, JSON.stringify(params)];
}

/**
 * The owning node supplies its shell and checks `cwd`, its home folder by default. A folder it
 * refuses is answered as `{ cwdError }` before anything is created: tmux itself would silently
 * start in the home folder instead.
 */
export function createTmuxSessionArgv(session: string, cwd?: string): string[] {
  const script = String.raw`
const cp=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const [session,requested]=process.argv.slice(1);
const home=require('node:os').homedir();
const cwd=requested===undefined?home:requested.replace(/^~(?=\/|$)/,()=>home);
const refusal=()=>{
  if(requested===undefined)return;
  if(!path.isAbsolute(cwd)||/[\u0000-\u001f\u007f-\u009f]/.test(cwd))return 'Working directory must be an absolute path';
  // tmux expands -c as a format; it keeps every # of a doubled ##[ , so such a folder is unreachable.
  if(cwd.includes('#['))return 'tmux cannot start in a folder with #[ in its path: '+cwd;
  try{
    if(!fs.statSync(cwd).isDirectory())return 'Working directory is not a folder: '+cwd;
    fs.accessSync(cwd,fs.constants.X_OK);
  }catch(error){
    if(error.code==='ENOENT'||error.code==='ENOTDIR')return 'Working directory does not exist: '+cwd;
    if(error.code==='EACCES'||error.code==='EPERM')return 'Working directory cannot be opened: '+cwd;
    throw error;
  }
};
const create=()=>{
// Must equal TMUX_FIELD_SEPARATOR in core/tmux-fields.ts: this snippet runs in
// its own node process and cannot import it, so the literal is repeated here.
const separator='<<FARMSLOT_TMUX_FIELD>>';
const args=['new-session','-d','-s',session,'-c',cwd.replaceAll('#','##'),'-P','-F',['#{window_index}','#{pane_index}','#{pane_id}','#{pane_pid}'].join(separator),process.env.SHELL||'/bin/sh'];
const r=cp.spawnSync('tmux',args,{encoding:'utf8'});
if(r.error)throw r.error;
if(r.status!==0)throw Error(r.stderr||'Could not create terminal');
const [window,pane,paneId,pid]=r.stdout.trim().split(separator);
const metadata=cp.spawnSync('tmux',['display-message','-p','-t',paneId,['#{window_name}','#{pane_title}','#{pane_current_command}','#{pane_current_path}'].join(separator)],{encoding:'utf8'});
if(metadata.error)throw metadata.error;
if(metadata.status!==0)throw Error(metadata.stderr||'Could not inspect created terminal');
const [windowName,title,command,actualCwd]=metadata.stdout.trimEnd().split(separator);
return {session,window,pane,paneId,target:paneId,pid:Number(pid),cwd:actualCwd||cwd,windowName,title,command};
};
const cwdError=refusal();
process.stdout.write(JSON.stringify(cwdError?{cwdError}:create()));
`;
  return ['node', '-e', script, session, ...(cwd === undefined ? [] : [cwd])];
}
