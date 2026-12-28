// Replaces the installed app after it quits.
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Exchanges two apps in one kernel operation (RENAME_SWAP), so there is always an installed app.
// Every Mac has osascript, but not Python or a compiler.
const EXCHANGE_SCRIPT = `
ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
function run(paths) {
  if ($.renamex_np(paths[0], paths[1], 2) !== 0) throw new Error("renamex_np failed");
}`;

// Prints which app is at a path: replacing the app, or its files, changes this text.
const FINGERPRINT_FORMAT = '%d:%i:%m';
const FINGERPRINT_FILES = ['Contents/Info.plist', 'Contents/MacOS'];

// Runs as `sh -c SWAP_SCRIPT` with every value as an argument, so no path is parsed as shell code.
export const SWAP_SCRIPT = `
set -u
trap '' HUP INT TERM
pid=$1; staged=$2; target=$3; work=$4; result=$5; version=$6; relaunch=$7; requirement=$8
max_wait=$9; installed=\${10}; exchange_script=\${11}
parent=\${target%/*}
incoming="$parent/.\${target##*/}.incoming-$pid"

exchange() { osascript -l JavaScript -e "$exchange_script" "$staged" "$target"; }
is_installed() {
  [ "$(stat -f '${FINGERPRINT_FORMAT}' ${FINGERPRINT_FILES.map((file) => `"$1/${file}"`).join(' ')})" = "$installed" ]
}
report() {
  printf '%s\\n%s\\n%s\\n' "$1" "$version" "$2" > "$result.tmp" && mv -f "$result.tmp" "$result"
}
finish() {
  report "$1" "$2"
  if [ "$3" = 1 ]; then open -n "$target"; fi
  rm -rf "$incoming" "$work"
  exit 0
}
undo() {
  if exchange; then finish "$1" "$2" "$relaunch"; fi
  # The previous app is still in the staging folder, so keep that folder.
  report failed "The previous version is at $staged."
  exit 0
}

tries=$((max_wait * 5))
while kill -0 "$pid" 2>/dev/null; do
  if [ "$tries" -le 0 ]; then finish failed 'Farmslot did not quit in time.' 0; fi
  tries=$((tries - 1))
  sleep 0.2
done

is_installed "$target" || finish skipped 'Another installation replaced the app.' "$relaunch"
if [ "$(stat -f %d "$staged")" != "$(stat -f %d "$parent")" ]; then
  ditto "$staged" "$incoming" || finish failed 'The update could not be copied.' "$relaunch"
  staged=$incoming
fi
if [ -n "$requirement" ]; then
  codesign --verify --deep --strict "$staged" && codesign --verify --strict "-R=$requirement" "$staged"
else
  codesign --verify --deep --strict "$staged"
fi || finish failed 'The downloaded update is damaged.' "$relaunch"

exchange || finish failed 'The update could not be moved into place.' "$relaunch"
# Check what came out: another installer may have replaced the app just before the exchange.
is_installed "$staged" || undo skipped 'Another installation replaced the app.'
if [ "$relaunch" = 1 ] && ! open -n "$target"; then
  undo failed 'macOS could not open the update. The previous version was restored.'
fi
finish installed '' 0
`;

/** Identify the app now at `app`, so the helper replaces that copy only. */
export async function fingerprintApp(app) {
  const files = FINGERPRINT_FILES.map((file) => join(app, file));
  const { stdout } = await run('/usr/bin/stat', ['-f', FINGERPRINT_FORMAT, ...files]);
  return stdout.trimEnd();
}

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
  installed,
  requirement = null,
  pid = process.pid,
  maxWaitSeconds = 60,
  env = process.env,
}) {
  const args = [pid, staged, target, workDir, resultPath, version, relaunch ? 1 : 0];
  args.push(requirement ?? '', maxWaitSeconds, installed, EXCHANGE_SCRIPT);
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
