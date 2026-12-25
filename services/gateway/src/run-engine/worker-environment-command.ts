import type { SlotVars } from '../core/config.js';
import { farmNodeCommand } from '../core/farm-node.js';
import { buildProjectCommandEnvPrefix } from '../core/project-env.js';
import { shellQuote } from '../core/tmux.js';

/**
 * Runs a command in the environment that the node's own agent-runtime builds. The program belongs
 * to the gateway and calls only the function every installed helper exports, so a node that has not
 * been updated yet still answers.
 */
const RUN_IN_WORKER_ENVIRONMENT = String.raw`
const {spawnSync}=require('node:child_process'),{constants}=require('node:os');
const [helper,command,...args]=process.argv.slice(1);
const environment=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
const result=spawnSync(command,args,{env:require(helper).nativeWorkerProcessEnvironment(environment),stdio:['ignore','inherit','inherit']});
if(result.error){console.error(result.error.message);process.exit(127)}
process.exit(result.status??128+(constants.signals[result.signal]??0));`;

/**
 * Shell command and stdin that run `body` in a native worker's environment. That environment may
 * hold credentials, so it goes on stdin and never on argv, where `ps` shows it: line one is the
 * JSON for the program above, the rest the exports its own Node may need to start.
 */
export function workerEnvironmentCommand(
  helper: string,
  environment: { set: Record<string, string>; unset: string[] },
  body: string,
  vars?: Pick<SlotVars, 'machineEnv'>,
): { command: string; stdin: string } {
  // The program runs on the farm's Node: on the project's, a broken pin would hide its own failure.
  const run = farmNodeCommand(
    `-e ${shellQuote(RUN_IN_WORKER_ENVIRONMENT)} ${shellQuote(helper)} /bin/sh -c ${shellQuote(body)}`,
    vars,
  );
  return {
    // The JSON waits in $1, which no exported or unset variable name can replace.
    command: `IFS= read -r _fs_env; set -- "$_fs_env"; eval "$(cat)" && printf '%s' "$1" | ${run}`,
    stdin: `${JSON.stringify(environment)}\n${buildProjectCommandEnvPrefix({ command_env: environment })}`,
  };
}
