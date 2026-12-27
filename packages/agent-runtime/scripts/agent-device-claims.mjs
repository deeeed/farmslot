// agent-device ownership claims: who holds a device, and stopping a detached daemon that holds only
// that device. The recipe adapter imports the guards. The gateway also sends this file to a slot's
// node as an inline program (services/gateway/src/host-services/node-program.ts), which runs
// `main(request)`, so it uses Node builtins only.
import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CLI_TIMEOUT_MS = 30_000;
/** A slot teardown has less time in total than an open that recovers its device. */
const TEARDOWN_READ_TIMEOUT_MS = 10_000;
/** A daemon closes its sessions and its XCTest runner before it exits. */
const EXIT_WAIT_MS = 10_000;
const CLAIM_READS = 3;
/** Node running the daemon script itself, as agent-device starts it: no options, no arguments. */
const DAEMON_COMMAND =
  /^(?:\/\S*\/)?node[\d.]*\s+\/\S*\/agent-device\/dist\/src\/(?:internal\/)?daemon\.js$/u;
/** Owners that may still run. Of these, agent-device itself releases only a superseded one. */
const RUNNING_OWNER = new Set(['live', 'owner-state-dir-gone', 'owner-daemon-superseded']);

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

function parseClaim(value) {
  if (!isRecord(value) || !isRecord(value.device) || !isRecord(value.owner)) return undefined;
  const { deviceKey, classification } = value;
  const { id: deviceId } = value.device;
  const { stateDir, pid, startTime } = value.owner;
  if (
    typeof deviceKey !== 'string' ||
    typeof classification !== 'string' ||
    typeof deviceId !== 'string' ||
    typeof stateDir !== 'string' ||
    !path.isAbsolute(stateDir) ||
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid <= 1
  )
    return undefined;
  return {
    deviceKey,
    deviceId,
    classification,
    stateDir,
    pid,
    startTime: typeof startTime === 'string' ? startTime : null,
  };
}

export async function runDeviceCli(cliPath, args, timeout = CLI_TIMEOUT_MS) {
  const { stdout } = await execFileAsync(process.execPath, [cliPath, 'device', ...args], {
    encoding: 'utf8',
    timeout,
  });
  return stdout;
}

/**
 * Every device's claims, not only one device's: one daemon can hold several devices, and stopping
 * it would end the other sessions too. An unreadable entry is `undefined`: it could be one of them.
 * `--stale` lists only stale claims; the plain list has the others and counts the stale ones, so a
 * different count means the claims changed between the two reads, and the answer is `undefined`.
 */
export async function readDeviceClaims(cliPath, timeout) {
  const list = async (...flags) => {
    const status = JSON.parse(await runDeviceCli(cliPath, ['status', ...flags, '--json'], timeout));
    if (!isRecord(status) || !isRecord(status.data) || !Array.isArray(status.data.claims))
      throw new Error('agent-device device status returned no claim list.');
    return { claims: status.data.claims, hiddenStale: status.data.hiddenStaleClaims };
  };
  const stale = await list('--stale');
  const others = await list();
  if (others.hiddenStale !== stale.claims.length) return undefined;
  return [...stale.claims, ...others.claims].map(parseClaim);
}

/** Whether the claim's pid is still the detached agent-device daemon that recorded the claim. */
async function isDetachedDaemon(claim) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      'ps',
      ['-ww', '-p', String(claim.pid), '-o', 'ppid=,lstart=,command='],
      { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } },
    ));
  } catch (error) {
    // ps exits 1 without output when the process is gone; there is nothing to stop then.
    if (error instanceof Error && 'code' in error && error.code === 1) return false;
    throw error;
  }
  const match = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/u.exec(stdout.trim());
  if (!match || match[1] !== '1' || !DAEMON_COMMAND.test(match[3])) return false;
  // The start time rules out a reused pid. Linux claims record boot id and clock ticks, which ps
  // does not print: without a comparable start time nothing is stopped.
  return claim.startTime === `posix:${Date.parse(match[2])}`;
}

/** Why the owner of `claim` must be left running; undefined when stopping it ends only its device. */
export async function daemonStopRefusal(claims, claim) {
  if (claims.some((entry) => !entry)) return 'another device claim cannot be read';
  if (claims.some((entry) => entry !== claim && entry.pid === claim.pid))
    return `daemon ${claim.pid} also holds another device`;
  if (!(await isDetachedDaemon(claim)))
    return `process ${claim.pid} is not verifiably the detached daemon that took the claim`;
  return undefined;
}

/** SIGTERM and a bounded wait. False when the daemon is still running after it. */
export async function stopDaemon(pid) {
  const deadline = Date.now() + EXIT_WAIT_MS;
  let signal = 'SIGTERM';
  for (;;) {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if (error.code === 'ESRCH') return true;
      throw error;
    }
    if (Date.now() >= deadline) return false;
    signal = 0;
    await delay(50);
  }
}

// ─── The node program: free one simulator ───

const absent = (error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
  throw error;
};

/** The recipe provider's own agent-device first, then the one installed on PATH. */
async function cliCandidates({ providerRoot, providerRootEnv }) {
  const candidates = [];
  const configured = (providerRoot ?? process.env[providerRootEnv ?? ''] ?? '').trim();
  const root =
    configured &&
    (await realpath(configured.replace(/^~(?=\/|$)/u, () => os.homedir())).catch(absent));
  // The package may be hoisted above the provider's own directory.
  for (let dir = root; dir; dir = dir === path.dirname(dir) ? undefined : path.dirname(dir))
    candidates.push(path.join(dir, 'node_modules/agent-device/bin/agent-device.mjs'));
  for (const dir of (process.env.PATH ?? '').split(path.delimiter))
    if (path.isAbsolute(dir)) candidates.push(path.join(dir, 'agent-device'));
  const installed = await Promise.all(candidates.map((file) => realpath(file).catch(absent)));
  return [...new Set(installed.filter(Boolean))];
}

/** The first CLI that answers for claims; versions before device claims do not know the command. */
async function claimsCli(candidates) {
  let reason;
  for (const cliPath of candidates) {
    try {
      return { cliPath, claims: await settledClaims(cliPath) };
    } catch (error) {
      const manifest = path.join(path.dirname(cliPath), '..', 'package.json');
      const text = await readFile(manifest, 'utf8').catch(absent);
      const version = text ? JSON.parse(text).version : 'of unknown version';
      reason ??= `agent-device ${version} at ${cliPath} reported no claims: ${messageOf(error).split('\n')[0]}`;
    }
  }
  return { reason };
}

/** A name may belong to several simulators: only a single match, or a single booted one, binds. */
async function simulatorUdid(simulator) {
  const { stdout } = await execFileAsync('xcrun', ['simctl', 'list', 'devices', '-j'], {
    encoding: 'utf8',
    timeout: TEARDOWN_READ_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  const matches = Object.values(JSON.parse(stdout).devices)
    .flat()
    .filter(({ name, udid }) => name === simulator || udid === simulator);
  const booted = matches.filter(({ state }) => state === 'Booted');
  return (matches.length === 1 ? matches : booted.length === 1 ? booted : [])[0]?.udid;
}

async function settledClaims(cliPath) {
  for (let read = 1; ; read += 1) {
    const claims = await readDeviceClaims(cliPath, TEARDOWN_READ_TIMEOUT_MS);
    if (claims || read === CLAIM_READS) return claims;
    await delay(250);
  }
}

/** Stop the claim's owner when it may still run. Returns why it was left alone, if it was. */
async function stopOwner(claims, claim, stopped) {
  const { classification, pid } = claim;
  if (classification === 'owner-process-dead') return undefined;
  if (!RUNNING_OWNER.has(classification)) return `its owner is ${classification}`;
  const refusal = await daemonStopRefusal(claims, claim);
  if (refusal) return refusal;
  if (!(await stopDaemon(pid))) return `daemon ${pid} still runs after SIGTERM`;
  stopped.push(pid);
  return undefined;
}

/**
 * Free `request.simulator` of agent-device claims: stop the detached daemon that holds it and no
 * other device, then let agent-device settle the claim. `outcome` is `free` when no claim on it is
 * left, `held` when one is, and `skipped` when claims could not be inspected here.
 */
export async function main(request) {
  const stopped = [];
  const answer = (outcome, detail) => ({ outcome, stopped, ...(detail ? { detail } : {}) });
  if (process.platform !== 'darwin') return answer('skipped', 'not a macOS host');
  const candidates = await cliCandidates(request);
  if (!candidates.length) return answer('skipped', 'agent-device is not installed');
  // Before the claims are read, so nothing slow runs between that read and a SIGTERM based on it.
  const udid = await simulatorUdid(request.simulator);
  if (!udid) return answer('skipped', `no single simulator matches ${request.simulator}`);
  const { cliPath, claims, reason } = await claimsCli(candidates);
  if (!cliPath) return answer('skipped', reason);

  const heldBy = (claims) =>
    claims.filter((claim) => claim?.deviceId.toLowerCase() === udid.toLowerCase());
  if (!claims) return answer('held', 'the device claims kept changing while they were read');
  const reasons = [];
  for (const claim of heldBy(claims)) {
    const refusal = await stopOwner(claims, claim, stopped);
    if (refusal) {
      reasons.push(refusal);
      // agent-device releases a superseded daemon's claim while that daemon runs, and no other.
      if (claim.classification !== 'owner-daemon-superseded') continue;
    }
    try {
      const target = ['--platform', 'ios', '--udid', udid];
      await runDeviceCli(cliPath, ['release', ...target, '--stale', '--json']);
    } catch (error) {
      // The claims read below decide the outcome; this only explains a claim that is left.
      reasons.push(`agent-device release failed: ${messageOf(error).split('\n')[0]}`);
    }
  }
  const left = heldBy(claims).length ? await settledClaims(cliPath) : claims;
  if (left?.every(Boolean) && !heldBy(left).length) return answer('free');
  return answer('held', reasons.join('; ') || 'a device claim could not be read or was left');
}
