import { isRecord } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import { shellQuote } from '../core/tmux.js';
import { runNodeProvision } from '../host-services/readiness-slot-ops.js';

/** One prebuilt Node download, and the wait for another slot's install on the same host. */
const PROVISION_LIMIT_SECONDS = 600;
/** The program stops its own steps first and names the one that ran out. */
const PROVISION_GRACE_MS = 15_000;

export interface NodePin {
  pin: string;
  /** The version file that declares it. */
  source: string;
  /** The declaration holds characters the diagnostic dropped, so `pin` is not what it says. */
  altered?: true;
}

/** `major.minor` or an exact version, without its `v`; aliases, ranges and bare majors are not installed. */
export function installableNodeVersion(pin: string): string | undefined {
  return /^v?(\d+\.\d+(?:\.\d+)?)$/.exec(pin)?.[1];
}

/**
 * Adds one Node version to the host's asdf and prints one JSON fact. It names the version in every
 * asdf command, so it reads and writes no version file, and leaves installed versions as they are.
 * The lock is in the asdf data directory it changes; every step inherits it, so an install that
 * outlives this program still holds it.
 */
const PROVISION_PROGRAM = String.raw`
import fcntl,json,os,re,shutil,signal,subprocess,sys,time
wanted=sys.argv[1]
deadline=time.monotonic()+float(sys.argv[2])
home=os.path.expanduser('~')
data=os.environ.get('ASDF_DATA_DIR') or os.path.join(home,'.asdf')
child=None
lock=None
def finish(**fact):
 print(json.dumps(fact))
 sys.exit(0)
def fail(message): finish(error=message)
def stop():
 if child is None: return
 # The group can outlive its leader. No group left, or only a zombie (EPERM on macOS), is stopped.
 try: os.killpg(child.pid,signal.SIGKILL)
 except (ProcessLookupError,PermissionError): pass
def cancelled(*_):
 stop()
 sys.exit(143)
for number in (signal.SIGTERM,signal.SIGINT,signal.SIGHUP): signal.signal(number,cancelled)
def run(args,path=None):
 global child
 name=' '.join([os.path.basename(args[0]),*args[1:3],*([] if len(args)<4 else [args[3]])])
 left=deadline-time.monotonic()
 if left<=0: fail(name+' was not started: the time limit was reached')
 env={key:value for key,value in os.environ.items() if key!='ASDF_NODEJS_VERSION'}
 if path: env['PATH']=path+os.pathsep+env.get('PATH','')
 child=subprocess.Popen(args,cwd=home,env=env,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True,pass_fds=() if lock is None else (lock,))
 try: out,err=child.communicate(timeout=left)
 except subprocess.TimeoutExpired:
  stop()
  try: child.communicate(timeout=5)
  except subprocess.TimeoutExpired: pass # A process that left the group holds the pipe; do not wait for it.
  fail(name+' did not finish within the time limit')
 out,err=(re.sub(r'\x1b\[[0-9;]*m','',part.decode(errors='replace')).strip() for part in (out,err))
 if child.returncode: fail('%s exited %d: %s'%(name,child.returncode,' '.join((err or out).split())[-400:]))
 return out
def acquire():
 global lock
 file=os.path.join(data,'.asdf-nodejs-install.lock')
 lock=os.open(file,os.O_RDWR|os.O_CREAT,0o600)
 while True:
  try: return fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
  except BlockingIOError:
   if time.monotonic()>=deadline: fail('another Node install still holds '+file)
   time.sleep(0.2)
def provision():
 asdf=shutil.which('asdf') or shutil.which(os.path.join(os.environ.get('ASDF_DIR') or os.path.join(home,'.asdf'),'bin','asdf'))
 if not asdf: fail('asdf is not on the worker shell PATH')
 if not os.path.isdir(os.path.join(data,'plugins','nodejs')): fail('the asdf nodejs plugin is not installed in '+data+' (asdf plugin add nodejs)')
 acquire()
 version=wanted
 if wanted.count('.')==1:
  # The trailing dot matters: asdf answers 24.1 with 24.19.0.
  found=(run([asdf,'latest','nodejs',wanted+'.']).split() or [''])[-1]
  if not re.fullmatch(r'\d+\.\d+\.\d+',found) or not found.startswith(wanted+'.'): fail('asdf knows no Node '+wanted+' release (asdf latest answered "'+found[:80]+'")')
  version=found
 bin=os.path.join(data,'installs','nodejs',version,'bin')
 present=os.path.isdir(os.path.dirname(bin))
 if not present: run([asdf,'install','nodejs',version])
 node=os.path.join(bin,'node')
 if not os.path.exists(node) or run([node,'--version'])!='v'+version: fail('the install at '+os.path.dirname(bin)+' has no working Node '+version+'; remove it with: asdf uninstall nodejs '+version)
 # Node 25 and later ship no Corepack; the probe that follows decides whether that matters.
 corepack=os.path.join(bin,'corepack')
 # An install that was already there may have its own package managers, which Corepack replaces.
 if not present and os.path.exists(corepack): run([corepack,'enable','--install-directory',bin],bin)
 run([asdf,'reshim','nodejs',version])
 finish(version=version,installed=not present)
try: provision()
except OSError as error: fail(str(error))
`;

export function nodeProvisionCommand(
  version: string,
  limitSeconds = PROVISION_LIMIT_SECONDS,
): string {
  // From home: the checkout's own pins must not choose the Python that runs this.
  return `cd "$HOME" && exec python3 -c ${shellQuote(PROVISION_PROGRAM.trim())} ${shellQuote(version)} ${limitSeconds}`;
}

interface NodeProvisionInput {
  vars: SlotVars;
  pins: readonly NodePin[];
  /** Wraps a script as the readiness probe's, so both see the same asdf and project environment. */
  inWorkerShell: (script: string) => string;
  signal?: AbortSignal;
  onStep: (detail: string) => void;
}

/** Installs each distinct pin, stopping at the first that cannot be. */
export async function provisionNodePins({
  vars,
  pins,
  inWorkerShell,
  signal,
  onStep,
}: NodeProvisionInput): Promise<{ versions: string[] } | { failure: string }> {
  const wanted = new Set<string>();
  for (const { pin, source, altered } of pins) {
    const version = altered ? undefined : installableNodeVersion(pin);
    if (!version)
      return {
        failure: `Node was not installed automatically: ${pin} from ${source} is neither major.minor nor an exact version.`,
      };
    wanted.add(version);
  }
  const versions: string[] = [];
  for (const version of wanted) {
    onStep(`Node ${version} is pinned but not installed on ${vars.machine}; adding it with asdf`);
    const result = await runNodeProvision(
      vars,
      inWorkerShell(nodeProvisionCommand(version)),
      PROVISION_LIMIT_SECONDS * 1000 + PROVISION_GRACE_MS,
      signal,
    );
    const fact = 'failure' in result ? { error: result.failure } : readFact(result.stdout);
    if (!('version' in fact))
      return { failure: `Node ${version} was not installed automatically: ${fact.error}.` };
    versions.push(fact.version);
    onStep(
      fact.installed
        ? `Installed Node ${fact.version} on ${vars.machine}; installed versions and defaults are unchanged`
        : `Node ${fact.version} was already installed on ${vars.machine}; refreshed its asdf shims`,
    );
  }
  return { versions };
}

function readFact(stdout: string): { version: string; installed: boolean } | { error: string } {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    // Anything but the program's one JSON line is a failed install, never a silent success.
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (isRecord(value) && typeof value.version === 'string')
    return { version: value.version, installed: value.installed === true };
  return {
    error:
      isRecord(value) && typeof value.error === 'string'
        ? value.error
        : `unreadable answer: ${line.slice(0, 200)}`,
  };
}
