import { readFile } from 'node:fs/promises';

/**
 * Node argv and stdin that run the gateway's review-terminal control code beside a
 * task's frozen runtime. Control code and its secret-strip policy come from the owning
 * gateway, even for a pre-change retained task, and resolve that task's other unchanged
 * dependencies without rewriting it.
 *
 * An input carrying the review environment (launch, resume) goes on stdin, never on
 * argv. Credential-free inputs (stop, inspect) stay on argv, so a node that predates
 * exec stdin can still cancel or inspect a review it is running.
 */
export async function reviewTerminalHelperCall(
  script: string,
  input: Record<string, unknown>,
): Promise<{ argv: string[]; stdin?: string }> {
  const scripts = new URL('../../../../packages/agent-runtime/scripts/', import.meta.url);
  const [control, policy] = await Promise.all(
    ['review-terminal.cjs', 'secret-env.cjs'].map((name) =>
      readFile(new URL(name, scripts), 'utf8'),
    ),
  );
  const argv = [
    'node',
    '-e',
    // The gateway's secret policy wins over the task's: a retained runtime may predate it.
    'const [code,policy,file,input]=process.argv.slice(1);process.argv=[process.execPath,file,input];const task=require("node:module").createRequire(file);const secrets={exports:{}};new Function("module","exports",policy)(secrets,secrets.exports);new Function("require",code)((id)=>id==="./secret-env.cjs"?secrets.exports:task(id));',
    control,
    policy,
    script,
  ];
  const payload = JSON.stringify(input);
  const credentialFree =
    (input.action === 'stop' || input.action === 'inspect') && input.environment === undefined;
  return credentialFree ? { argv: [...argv, payload] } : { argv, stdin: payload };
}
