// Replaces the installed app after it quits.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rm } from 'node:fs/promises';

// Runs as `sh -c SWAP_SCRIPT` with every value as an argument, so no path is parsed as shell code.
// Both renames stay on one volume, so each either happens completely or not at all.
export const SWAP_SCRIPT = `
set -u
trap '' HUP INT TERM
pid=$1; staged=$2; target=$3; work=$4; result=$5; version=$6; relaunch=$7; requirement=$8
max_wait=$9
parent=\${target%/*}
name=\${target##*/}
backup="$parent/.$name.previous-$pid"
incoming="$parent/.$name.incoming-$pid"

finish() {
  printf '%s\\n%s\\n%s\\n' "$1" "$version" "$2" > "$result.tmp" && mv -f "$result.tmp" "$result"
  if [ "$3" = 1 ]; then open -n "$target"; fi
  rm -rf "$incoming" "$work"
  [ "$1" = installed ] && rm -rf "$backup"
  exit 0
}

tries=$((max_wait * 5))
while kill -0 "$pid" 2>/dev/null; do
  if [ "$tries" -le 0 ]; then finish failed 'Farmslot did not quit in time.' 0; fi
  tries=$((tries - 1))
  sleep 0.2
done

[ -d "$target" ] || finish failed 'The installed app was moved.' 0
if [ "$(stat -f %d "$staged")" != "$(stat -f %d "$parent")" ]; then
  ditto "$staged" "$incoming" || finish failed 'The update could not be copied.' "$relaunch"
  staged=$incoming
fi
if [ -n "$requirement" ]; then
  codesign --verify --deep --strict "$staged" && codesign --verify --strict "-R=$requirement" "$staged"
else
  codesign --verify --deep --strict "$staged"
fi || finish failed 'The downloaded update is damaged.' "$relaunch"

mv "$target" "$backup" || finish failed 'The installed app could not be replaced.' "$relaunch"
if mv "$staged" "$target"; then finish installed '' "$relaunch"; fi
if mv "$backup" "$target"; then
  finish failed 'The update could not be moved into place. The previous version was restored.' "$relaunch"
fi
finish failed "The previous version is at $backup." 0
`;

/** The helper's environment: what `open` needs, and this app's own settings for the relaunch. */
function helperEnv(env) {
  const keep = ['HOME', 'LANG', 'LOGNAME', 'SHELL', 'TMPDIR', 'USER'];
  const entries = Object.entries(env).filter(
    ([name]) => keep.includes(name) || name.startsWith('FARMSLOT_DESKTOP_'),
  );
  return { ...Object.fromEntries(entries), PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
}

/** Start the detached helper that installs `staged` over `target` once `pid` has exited. */
export async function launchSwap({
  staged,
  target,
  workDir,
  resultPath,
  version,
  relaunch,
  requirement = null,
  pid = process.pid,
  maxWaitSeconds = 60,
  env = process.env,
}) {
  const args = [pid, staged, target, workDir, resultPath, version, relaunch ? 1 : 0];
  args.push(requirement ?? '', maxWaitSeconds);
  const helper = spawn('/bin/sh', ['-c', SWAP_SCRIPT, 'farmslot-update', ...args.map(String)], {
    cwd: '/',
    detached: true,
    env: helperEnv(env),
    stdio: 'ignore',
  });
  await once(helper, 'spawn');
  helper.unref();
  return helper;
}

/** Read and remove what the last swap reported: null, or its outcome, version and message. */
export async function takeSwapResult(resultPath) {
  let text;
  try {
    text = await readFile(resultPath, 'utf8');
  } catch (error) {
    // No swap ran since the last launch.
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  await rm(resultPath);
  const [outcome, version, message] = text.split('\n');
  return { outcome, version, message };
}
