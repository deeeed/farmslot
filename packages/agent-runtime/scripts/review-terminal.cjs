// Runner-neutral terminal lifecycle. Inputs come from the owning gateway, never PR content.
const fs = require('node:fs'),
  path = require('node:path'),
  cp = require('node:child_process');
const { sandbox } = require('./review-filesystem.cjs');
const { answerCodexFolderAccess } = require('./review-codex-folder-access.cjs');
// Gateway and installer secrets a review terminal never receives. The gateway's control call
// supplies its own copy of this policy, so a retained runtime that predates it still strips them.
const { STRIPPED_SECRET_KEYS: SECRET_KEYS } = require('./secret-env.cjs');
// The gateway sends the input on stdin so its environment never shows on argv. An older
// caller still passes it as one explicit argument.
const rawInput = process.argv[2] || fs.readFileSync(0, 'utf8');
if (!rawInput.trim()) throw new Error('Review terminal input is missing');
const input = JSON.parse(rawInput);
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const tmux = (args) => cp.spawnSync('tmux', args, { cwd: '/', encoding: 'utf8' });
const check = (result) => {
  if (result.status !== 0)
    throw Error(result.stderr || result.error?.message || 'Terminal operation failed');
  return result.stdout.trim();
};
const target = input.session;

/**
 * Answer Codex's Folder access screen for a launch record. The one Enter per
 * launch is claimed by creating `claim` exclusively, so overlapping or replayed
 * helpers (a gateway restart can leave the first one running) never send two.
 * The marker goes `watching` → `done`; a replay of an unfinished one resumes here.
 */
async function codexHandshake(marker, claim, record, folders) {
  try {
    await answerCodexFolderAccess({
      isAnswerClaimed: () => fs.existsSync(claim),
      capture: () => {
        const pane = tmux(['capture-pane', '-p', '-t', target]);
        return pane.status === 0 ? pane.stdout : null;
      },
      claimAnswer: () => {
        try {
          fs.writeFileSync(claim, record.runId, { mode: 0o600, flag: 'wx' });
          return true;
        } catch (error) {
          if (error.code === 'EEXIST') return false;
          throw error;
        }
      },
      sendEnter: () => check(tmux(['send-keys', '-t', target, 'Enter'])),
      folders,
    });
  } catch (error) {
    tmux(['kill-session', '-t', target]);
    throw error;
  }
  if (fs.existsSync(claim)) record.folderAccess = 'restricted';
  record.codexHandshake = 'done';
  // Replace, never truncate in place: a helper killed mid-write must not leave a
  // marker every replay then fails to parse. Per-process name: helpers can overlap.
  const temporary = `${marker}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(temporary, marker);
}

function releaseLaunchLock(lockPath, token) {
  if (!fs.existsSync(lockPath)) return;
  try {
    const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (current?.token === token) fs.unlinkSync(lockPath);
  } catch (err) {
    if (err.code !== 'ENOENT')
      process.stderr.write(`Launch lock release warning: ${err.message}\n`);
  }
}

async function withLaunchLock(lockPath, work) {
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token }), {
        mode: 0o600,
        flag: 'wx',
      });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const stat = fs.statSync(lockPath);
        const raw = fs.readFileSync(lockPath, 'utf8');
        const holder = JSON.parse(raw);
        if (Date.now() - stat.mtimeMs > 60000) stale = true;
        else if (typeof holder?.pid === 'number' && typeof process.kill === 'function') {
          try {
            process.kill(holder.pid, 0);
          } catch (killErr) {
            if (killErr.code === 'ESRCH') stale = true;
          }
        }
      } catch (statErr) {
        if (statErr.code === 'ENOENT' || statErr instanceof SyntaxError) continue;
        throw statErr;
      }
      if (stale) {
        try {
          fs.unlinkSync(lockPath);
        } catch (unlinkErr) {
          if (unlinkErr.code !== 'ENOENT') throw unlinkErr;
        }
        continue;
      }
      if (Date.now() >= deadline)
        throw new Error('Review terminal launch lock is held by another operation', {
          cause: error,
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    return await work();
  } finally {
    releaseLaunchLock(lockPath, token);
  }
}

async function main() {
  if (!['launch', 'resume', 'inspect', 'stop'].includes(input.action))
    throw Error('Unknown review terminal action');
  if (
    ['launch', 'resume'].includes(input.action) &&
    (typeof input.runner !== 'string' ||
      !input.runner ||
      typeof input.model !== 'string' ||
      !input.model)
  )
    throw Error('Review terminal launch requires a runner and model');
  if (
    !/^[a-zA-Z0-9_-]+$/.test(input.session) ||
    !path.isAbsolute(input.task) ||
    !path.isAbsolute(input.cwd)
  )
    throw Error('Invalid review terminal identity');
  const marker = path.join(input.task, '.terminal-launch.json');
  const cancelled = path.join(input.task, '.terminal-cancelled');
  if (input.resumeCommandId !== undefined && !/^[a-zA-Z0-9_-]+$/.test(input.resumeCommandId))
    throw Error('Invalid review continuation command');
  const cancelledCommand = input.resumeCommandId
    ? path.join(input.task, `.terminal-cancelled-${input.resumeCommandId}`)
    : undefined;
  const claim = path.join(input.task, '.terminal-folder-access-claim');
  const readTerminalState = () => {
    const existing = fs.existsSync(marker)
      ? JSON.parse(fs.readFileSync(marker, 'utf8'))
      : undefined;
    if (
      existing &&
      (existing.runId !== input.runId ||
        existing.workspaceId !== input.workspaceId ||
        existing.session !== input.session)
    )
      throw Error('Review terminal identity changed');
    const has = tmux(['has-session', '-t', '=' + target]);
    if (![0, 1].includes(has.status)) check(has);
    if (
      has.status === 0 &&
      check(tmux(['show-option', '-v', '-t', target, '@farmslot-review-workspace'])) !==
        input.workspaceId
    )
      throw Error('Review terminal belongs to another workspace');
    return { existing, has };
  };
  if (input.action === 'stop' || input.action === 'inspect') {
    const { existing, has } = readTerminalState();
    if (input.action === 'stop') {
      if (cancelledCommand) fs.writeFileSync(cancelledCommand, input.runId, { mode: 0o600 });
      fs.writeFileSync(cancelled, input.runId, { mode: 0o600 });
      if (has.status === 0) check(tmux(['kill-session', '-t', target]));
      process.stdout.write(JSON.stringify({ stopped: true }));
      return;
    }
    process.stdout.write(JSON.stringify({ exists: has.status === 0, launch: existing }));
    return;
  }
  const lockPath = path.join(input.task, '.terminal-launch.lock');
  await withLaunchLock(lockPath, async () => {
    let { existing, has } = readTerminalState();
    let previousAttempt;
    if (input.action === 'resume') {
      if (cancelledCommand && fs.existsSync(cancelledCommand))
        throw new Error('Review terminal continuation was cancelled');
      if (
        typeof input.resumeSessionId !== 'string' ||
        !input.resumeSessionId.trim() ||
        typeof input.resumeCommandId !== 'string' ||
        !/^[a-zA-Z0-9_-]+$/.test(input.resumeCommandId)
      )
        throw new Error('Review terminal continuation requires its saved conversation and command');
      if (
        existing?.resumeCommandId === input.resumeCommandId &&
        existing.resumeSessionId !== input.resumeSessionId
      )
        throw new Error('Review terminal continuation conversation changed');
    }
    const isColdRelaunch =
      input.action === 'launch' &&
      typeof input.resumeCommandId === 'string' &&
      input.resumeCommandId.length > 0;
    if (isColdRelaunch && cancelledCommand && fs.existsSync(cancelledCommand))
      throw new Error('Review terminal launch was cancelled');
    if (
      (input.action === 'resume' || isColdRelaunch) &&
      existing?.resumeCommandId !== input.resumeCommandId
    ) {
      if (has.status === 0)
        throw new Error('The retained reviewer is live; continue it without relaunching');
      const prior = path.join(input.task, `.terminal-launch.before-${input.resumeCommandId}.json`);
      previousAttempt =
        existing ?? (fs.existsSync(prior) ? JSON.parse(fs.readFileSync(prior, 'utf8')) : undefined);
      const matchesPreviousIdentity =
        previousAttempt &&
        previousAttempt.runId === input.runId &&
        previousAttempt.workspaceId === input.workspaceId &&
        previousAttempt.session === input.session &&
        previousAttempt.runner === input.runner &&
        previousAttempt.model === input.model;
      if (
        input.action === 'resume' &&
        (!matchesPreviousIdentity ||
          typeof previousAttempt.signalAttemptId !== 'string' ||
          !previousAttempt.signalAttemptId)
      )
        throw new Error('Retained review terminal identity is unavailable or changed');
      if (isColdRelaunch && previousAttempt && !matchesPreviousIdentity)
        throw new Error('Retained review terminal identity is unavailable or changed');
      if (fs.existsSync(cancelled) && fs.readFileSync(cancelled, 'utf8') !== input.runId)
        throw new Error('Retained review cancellation belongs to another run');
      if (previousAttempt && !fs.existsSync(prior))
        fs.writeFileSync(prior, JSON.stringify(previousAttempt), { mode: 0o600, flag: 'wx' });
      if (fs.existsSync(marker)) fs.unlinkSync(marker);
      for (const file of [cancelled, claim]) {
        if (!fs.existsSync(file)) continue;
        fs.renameSync(file, `${file}.before-${input.resumeCommandId}`);
      }
      existing = undefined;
    }
    if (fs.existsSync(cancelled) || (cancelledCommand && fs.existsSync(cancelledCommand)))
      throw new Error('Review terminal launch was cancelled');
    if (existing) {
      if (existing.runner !== input.runner || existing.model !== input.model)
        throw Error(
          'Review terminal receipt does not match the requested runner and model; request a new review',
        );
      if (has.status !== 0) throw Error('Review terminal exited; explicit retry required');
      if (existing.codexHandshake && existing.codexHandshake !== 'done')
        await codexHandshake(marker, claim, existing, [input.cwd, fs.realpathSync(input.cwd)]);
      process.stdout.write(JSON.stringify(existing));
      return;
    }
    if (has.status === 0) throw Error('Review terminal exists without a launch record');
    const cwd = fs.realpathSync(input.cwd),
      task = fs.realpathSync(input.task);
    const gitRoot = check(
      cp.spawnSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
        encoding: 'utf8',
      }),
    );
    const policy = {
      readOnlyRoots: [
        cwd,
        fs.realpathSync(gitRoot),
        ...(input.readOnlyRoots ?? (input.support ? [input.support] : [])).map((root) =>
          fs.realpathSync(root),
        ),
      ],
      writableRoots: [task, ...(input.writableRoots ?? []).map((root) => fs.realpathSync(root))],
    };
    const promptFile = path.join(task, '.terminal-prompt.txt');
    fs.writeFileSync(promptFile, input.prompt, { mode: 0o600 });
    const environment = {
      ...process.env,
      ...input.environment.set,
      DISABLE_OMX: '1',
      DISABLE_OMC: '1',
    };
    for (const key of [...input.environment.unset, ...SECRET_KEYS]) delete environment[key];
    const {
      workspaceTrustByRunner,
      reviewConfigurationRootsByRunner,
      terminalReviewRefusalByRunner,
      reviewRuntimeRootsByRunner,
      reviewTemporaryDirectoryVariablesByRunner,
    } = require('./workspace-trust.cjs');
    if (terminalReviewRefusalByRunner[input.runner])
      throw new Error(terminalReviewRefusalByRunner[input.runner]);
    const runtimeRoots = (
      reviewRuntimeRootsByRunner[input.runner]?.(environment) ?? input.runtimeRoots
    ).map((root) => root.replace(/^~(?=\/|$)/, environment.HOME));
    const guard = await sandbox(
      policy,
      runtimeRoots,
      reviewConfigurationRootsByRunner[input.runner]?.(cwd) ?? [],
    );
    environment.TMPDIR = guard.temporaryDirectory;
    Object.assign(
      environment,
      Object.fromEntries(
        (
          input.temporaryDirectoryVariables ??
          reviewTemporaryDirectoryVariablesByRunner?.[input.runner] ??
          []
        ).map((name) => [name, guard.temporaryDirectory]),
      ),
    );
    environment.FARMSLOT_SIGNAL_ATTEMPT_ID =
      input.signalAttemptId ??
      previousAttempt?.signalAttemptId ??
      require('node:crypto').randomUUID();
    // This helper accepts only the gateway's farm review launch, after identity and source-policy checks.
    workspaceTrustByRunner[input.runner]?.(cwd, environment, undefined, {
      executable: input.executable,
      processSandbox: guard.sandbox,
      inspectionCwd: guard.temporaryDirectory,
    });
    const commandFile = path.join(task, '.terminal-start.cjs');
    const record = {
      runId: input.runId,
      workspaceId: input.workspaceId,
      session: input.session,
      runner: input.runner,
      model: input.model,
      startedAt: new Date().toISOString(),
      signalAttemptId: environment.FARMSLOT_SIGNAL_ATTEMPT_ID,
      ...(input.action === 'resume'
        ? { resumeCommandId: input.resumeCommandId, resumeSessionId: input.resumeSessionId }
        : isColdRelaunch
          ? { resumeCommandId: input.resumeCommandId }
          : {}),
      ...(input.runner === 'codex' ? { codexHandshake: 'watching' } : {}),
    };
    // The environment travels in a 0600 file, never on the tmux argv where `ps` shows it.
    // The launcher reads it and deletes it in a finally, so a malformed file never stays
    // behind. It keeps the pane's own tmux variables, then strips unset names and
    // secrets again in case the tmux server environment carries them.
    const environmentFile = path.join(task, '.terminal-env.json');
    const launch = `const cp=require('node:child_process'),fs=require('node:fs');const file=${JSON.stringify(environmentFile)};let saved;try{saved=JSON.parse(fs.readFileSync(file,'utf8'));}finally{fs.rmSync(file,{force:true});}const env={...process.env,...saved.set};for(const key of ['TERM','TMUX','TMUX_PANE'])if(process.env[key]!==undefined)env[key]=process.env[key];for(const key of [...saved.unset,...${JSON.stringify(SECRET_KEYS)}])delete env[key];const r=cp.spawnSync(${JSON.stringify(guard.sandbox.executable)},${JSON.stringify([...guard.sandbox.args, '/bin/sh', '-c', input.command])},{cwd:${JSON.stringify(cwd)},env,stdio:'inherit'});process.exit(r.status??1);`;
    fs.writeFileSync(commandFile, launch, { mode: 0o600 });
    fs.writeFileSync(marker, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    fs.rmSync(environmentFile, { force: true });
    fs.writeFileSync(
      environmentFile,
      JSON.stringify({
        set: Object.fromEntries(
          Object.entries(environment).filter(([, value]) => typeof value === 'string'),
        ),
        unset: input.environment.unset,
      }),
      { mode: 0o600, flag: 'wx' },
    );
    try {
      check(
        tmux([
          'new-session',
          '-d',
          '-s',
          input.session,
          '-c',
          cwd,
          `${quote(process.execPath)} ${quote(commandFile)}`,
          ';',
          'set-option',
          '-t',
          target,
          '@farmslot-review-workspace',
          input.workspaceId,
        ]),
      );
    } catch (error) {
      fs.rmSync(environmentFile, { force: true });
      throw error;
    }
    if (fs.existsSync(cancelled) || (cancelledCommand && fs.existsSync(cancelledCommand))) {
      check(tmux(['kill-session', '-t', target]));
      fs.rmSync(environmentFile, { force: true });
      throw new Error('Review terminal launch was cancelled');
    }
    if (record.codexHandshake) await codexHandshake(marker, claim, record, [input.cwd, cwd]);
    process.stdout.write(JSON.stringify(record));
  });
}
main().catch((error) => {
  process.stderr.write(String(error));
  process.exitCode = 1;
});
