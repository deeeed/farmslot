import type { Run } from '@farmslot/protocol';

import {
  type ProjectVars,
  type RawProjectJson,
  resolveSlot,
  type SlotVars,
} from '../core/config.js';
import { withMachineEnv } from '../core/project-env.js';
import { shellQuote } from '../core/tmux.js';
import { execResourceCommand, type ResourceCommandExec } from '../fleet/resource-exec.js';
import { isSlotResourceConfigured } from '../fleet/resource-manager.js';
import { withAllowedMachineEnv, wrapWorkerShellCommand } from '../runners/launch-command.js';

import {
  blindEnvironmentNames,
  type BlindTrialWorkerBoundary,
  blindTrialWorkerBoundary,
  withBlindTrialBoundary,
} from './blind-git.js';
import { verifyBlindTrialForDispatch } from './blind-trial.js';

/** How long a started browser gets to answer as this trial's own. */
const READY_ATTEMPTS = 60;
const READY_INTERVAL_S = 0.5;
const PROBE_TIMEOUT_MS = 30_000;

/**
 * Whether the slot has a browser resource the gateway starts for a capsule
 * trial. Its worker is pointed at the capsule CDP port, so that is where its
 * browser must run. A resource whose own provider launches and adopts its
 * browser sets `blindTrialBrowser: false` and keeps that port to itself.
 */
export function usesBlindTrialBrowser(
  projectJson: RawProjectJson,
  slotResources: Record<string, unknown> | undefined,
): boolean {
  return Object.entries(projectJson.resources ?? {}).some(
    ([id, def]) =>
      def.type === 'browser' &&
      def.blindTrialBrowser !== false &&
      isSlotResourceConfigured(slotResources, id),
  );
}

// The browser, its profile and its pid live in the worker's private temp
// directory ($TMPDIR inside the boundary). blind-git.py stops the recorded
// browser before restore removes that directory. `owned` holds only for the
// browser this launcher started: its recorded pid runs with this profile, holds
// the listening socket on 127.0.0.1, the address the probe and the worker use,
// and answers the CDP version endpoint there. `ps` is the boundary's own copy
// on PATH; the system one is denied in the seatbelt.
function trialBrowserShell(port: number): string {
  return [
    'set -u',
    `PORT=${port}`,
    '[ -n "${TMPDIR:-}" ] || { echo "the trial boundary has no private temp directory" >&2; exit 3; }',
    'D="$TMPDIR/farmslot-trial-browser"; P="$D/profile"',
    'recorded() { pid=$(cat "$D/pid" 2>/dev/null) && [ -n "$pid" ] && ps -ww -o command= -p "$pid" 2>/dev/null | grep -qF -- "--user-data-dir=$P"; }',
    'owned() { recorded && lsof -nP -a -p "$pid" -iTCP@127.0.0.1:"$PORT" -sTCP:LISTEN -t >/dev/null 2>&1 && curl -fsS --max-time 2 "http://127.0.0.1:$PORT/json/version" 2>/dev/null | grep -qF webSocketDebuggerUrl; }',
  ].join('\n');
}

/** Exits 0 only when this trial's own browser answers on its capsule port. */
export function trialBrowserProbeCommand(port: number): string {
  return `${trialBrowserShell(port)}\nowned`;
}

/**
 * Starts this trial's browser and waits until it answers as its own. Chrome is
 * spawned directly, never through LaunchServices, so it stays in the seatbelt.
 * A browser that does not come up is stopped, and its log is the error.
 */
export function trialBrowserStartCommand(
  port: number,
  attempts: number,
  intervalSeconds: number,
): string {
  const origin = shellQuote(`--remote-allow-origins=http://127.0.0.1:${port}`);
  return [
    trialBrowserShell(port),
    'gone() { i=0; while kill -0 "$1" 2>/dev/null && [ "$i" -lt 50 ]; do i=$((i+1)); sleep 0.1; done; ! kill -0 "$1" 2>/dev/null; }',
    // One start at a time, and never alongside restore: the `starting` link names
    // its holder, a start's shell pid or `restore`. blind-git.py waits for a live
    // start to end before it takes the link, so a start the gateway lost (a
    // dropped node connection) finishes before restore looks for its browser. The
    // temp directory is never recreated: a start after restore removed it fails.
    'L="$D/starting"',
    '{ mkdir "$D" 2>/dev/null || [ -d "$D" ]; } || { echo "the trial temp directory is gone" >&2; exit 3; }',
    'if ! ln -s "$$" "$L" 2>/dev/null; then o=$(readlink "$L" 2>/dev/null); case "$o" in ""|*[!0-9]*) echo "the trial capsule is being restored" >&2; exit 1;; esac',
    '  if kill -0 "$o" 2>/dev/null; then echo "an earlier start of this trial browser (shell $o) is still running" >&2; exit 1; fi',
    '  ln -s "$$" "$L.$$" && mv -f "$L.$$" "$L" || exit 1; fi',
    'trap \'rm -f "$L"\' EXIT',
    // A recorded browser that no longer answers as ours holds the profile. Its
    // record is kept until it has exited, so restore can still find it.
    'if recorded; then kill "$pid" 2>/dev/null; gone "$pid" || { kill -9 "$pid" 2>/dev/null; gone "$pid"; } || { echo "the previous trial browser (pid $pid) did not exit" >&2; exit 1; }; fi',
    'bin=',
    'for c in "${RECIPE_HARNESS_CHROME_BIN:-}" "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" "/Applications/Chromium.app/Contents/MacOS/Chromium"; do if [ -n "$c" ] && [ -x "$c" ]; then bin=$c; break; fi; done',
    '[ -n "$bin" ] || { echo "no Chrome to start: set RECIPE_HARNESS_CHROME_BIN or install Google Chrome" >&2; exit 3; }',
    'mkdir -p "$P"',
    `"$bin" --headless=new --no-sandbox --no-first-run --no-default-browser-check --user-data-dir="$P" --remote-debugging-port="$PORT" ${origin} about:blank </dev/null >"$D/browser.log" 2>&1 &`,
    'pid=$!; echo "$pid" >"$D/pid"',
    `i=0; while [ "$i" -lt ${attempts} ]; do owned && exit 0; kill -0 "$pid" 2>/dev/null || break; i=$((i+1)); sleep ${intervalSeconds}; done`,
    'kill "$pid" 2>/dev/null; gone "$pid" || kill -9 "$pid" 2>/dev/null',
    'echo "browser $bin (pid $pid) did not answer as this trial\'s own on port $PORT" >&2',
    'tail -c 600 "$D/browser.log" >&2',
    'exit 1',
  ].join('\n');
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 600 ? `…${trimmed.slice(-600)}` : trimmed;
}

/**
 * Starts the trial browser on its capsule CDP port, or throws an infra reason.
 * `inBoundary` wraps a command as the worker's own commands run, so the probe
 * also proves the worker can reach the port from inside its sandbox.
 */
export async function startBlindTrialBrowser(params: {
  port: number;
  inBoundary: (command: string) => string;
  exec: (
    command: string,
    timeoutMs: number,
  ) => Promise<{ exitCode: number; stderr: string; stdout: string }>;
  readyAttempts?: number;
  readyIntervalSeconds?: number;
}): Promise<'live' | 'started'> {
  const { port } = params;
  const attempts = params.readyAttempts ?? READY_ATTEMPTS;
  const interval = params.readyIntervalSeconds ?? READY_INTERVAL_S;
  const probe = await params.exec(
    params.inBoundary(trialBrowserProbeCommand(port)),
    PROBE_TIMEOUT_MS,
  );
  if (probe.exitCode === 0) return 'live';
  const started = await params.exec(
    params.inBoundary(trialBrowserStartCommand(port, attempts, interval)),
    PROBE_TIMEOUT_MS + attempts * interval * 1000,
  );
  if (started.exitCode !== 0)
    throw new Error(
      `Blind trial browser did not start on its capsule CDP port ${port} (exit ${started.exitCode}): ` +
        `${tail(started.stderr) || tail(started.stdout) || 'no output'}`,
    );
  return 'started';
}

export interface BlindTrialBrowserDeps {
  exec: ResourceCommandExec;
  slotResources: (slotId: string) => Promise<Record<string, unknown> | undefined>;
}

const defaultDeps: BlindTrialBrowserDeps = {
  exec: execResourceCommand,
  slotResources: async (slotId) => (await resolveSlot(slotId)).slot.resources,
};

/**
 * A capsule trial's worker uses only its own browser on FARMSLOT_BLIND_CDP_PORT.
 * Prepare starts the slot browser outside the sandbox on the slot port, which
 * the boundary refuses. For a slot with a browser resource the trial browser is
 * started here instead, inside the boundary, before the worker launches, on the
 * port the worker environment names (the same `blindTrialWorkerBoundary`). A
 * trial whose browser does not answer there fails at launch with that reason.
 */
export async function ensureBlindTrialBrowser(
  run: Pick<Run, 'domain'>,
  boundary: BlindTrialWorkerBoundary | undefined,
  launch: { vars: SlotVars; project: ProjectVars | undefined },
  deps: BlindTrialBrowserDeps = defaultDeps,
): Promise<'live' | 'started' | 'not-applicable'> {
  const port = boundary?.browserCdpPort;
  const { vars, project } = launch;
  if (!boundary || !port || !project) return 'not-applicable';
  if (!usesBlindTrialBrowser(project.projectJson, await deps.slotResources(vars.slotId)))
    return 'not-applicable';
  // The worker launch's own wrapping: only allowlisted pool entries reach the boundary.
  const machineVars = withAllowedMachineEnv(vars, blindEnvironmentNames());
  return startBlindTrialBrowser({
    port,
    inBoundary: (command) =>
      wrapWorkerShellCommand(
        withMachineEnv(withBlindTrialBoundary(command, boundary), machineVars),
        { projectJson: project.projectJson, vars, projectVars: project, runDomain: run.domain },
      ),
    exec: (command, timeoutMs) => deps.exec(vars.slotId, vars.remoteRepo, command, timeoutMs),
  });
}

/** Dispatch's last blind check: the isolation is intact and the trial browser answers. */
export async function verifyBlindTrialWorkerForDispatch(
  run: Run,
  retained: boolean,
  launch: { vars: SlotVars; project: ProjectVars | undefined },
): Promise<void> {
  await verifyBlindTrialForDispatch(run, retained, launch);
  if (!run.engineState?.evalExperiment) return;
  const browser = await ensureBlindTrialBrowser(run, blindTrialWorkerBoundary(run), launch);
  if (browser !== 'not-applicable')
    console.log(`[dispatch] blind trial ${run.id} browser ${browser} on its capsule CDP port`);
}
