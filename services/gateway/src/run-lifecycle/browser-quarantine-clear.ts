import {
  BROWSER_DETACHED_LAUNCH_UNPROVEN_FILENAME,
  BROWSER_VALIDATION_QUARANTINE_PREFIX,
} from '@farmslot/protocol/node/farm-paths';

import { execOnSlot, farmNodeCommand, type SlotVars } from '../core/index.js';
import { shellQuote } from '../core/tmux.js';

const CLEAR_QUARANTINE_SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

const input = JSON.parse(process.argv[1]);
const markerName = input.markerName;
const quarantinePrefix = input.quarantinePrefix;
const quarantineRoot = input.quarantineRoot || null;
const freshMarkerGraceMs =
  typeof input.freshMarkerGraceMs === 'number' && input.freshMarkerGraceMs >= 0
    ? input.freshMarkerGraceMs
    : 30000;
const cdpPort = input.cdpPort ? Number(input.cdpPort) : null;
const repo = input.repo || null;
const runtimeDir = input.runtimeDir || null;
const uid = typeof process.getuid === 'function' ? process.getuid() : null;

function safeRealpath(target) {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

function statOwnedRegularFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  if (uid !== null && stat.uid !== uid) return null;
  return stat;
}

function readPortMarker(file, expectedPort) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (uid !== null && stat.uid !== uid) || stat.size <= 0 || stat.size > 4096) {
      return { valid: false, mtimeMs: stat.mtimeMs };
    }
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (parsed.schemaVersion !== 1 || parsed.port !== expectedPort || typeof parsed.profile !== 'string') {
      return { valid: false, mtimeMs: stat.mtimeMs };
    }
    const lease = typeof parsed.lease === 'string' && /^[a-f0-9]{64}$/u.test(parsed.lease) ? parsed.lease : null;
    return { valid: true, profile: path.resolve(parsed.profile), lease, mtimeMs: stat.mtimeMs };
  } catch {
    return { valid: false, mtimeMs: Date.now() };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function findProfileMarkers(root, maxDepth) {
  const found = [];
  function walk(dir, depth) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === markerName) {
        found.push({ profile: path.resolve(dir), marker: full });
      } else if (entry.isDirectory() && depth < maxDepth) {
        walk(full, depth + 1);
      }
    }
  }
  walk(root, 0);
  return found;
}

let portMarkerPath = null;
let portMarkerInfo = null;
const qRoot = quarantineRoot
  ? safeRealpath(quarantineRoot)
  : uid !== null
    ? path.join(safeRealpath('/tmp'), quarantinePrefix + uid)
    : null;
if (cdpPort && qRoot) {
  const candidate = path.join(qRoot, 'port-' + cdpPort + '.json');
  if (statOwnedRegularFile(candidate)) {
    portMarkerPath = candidate;
    portMarkerInfo = readPortMarker(candidate, cdpPort);
  }
}

const profileMarkers = new Map();
if (portMarkerInfo && portMarkerInfo.valid && portMarkerInfo.profile) {
  const pm = path.join(portMarkerInfo.profile, markerName);
  const pmStat = statOwnedRegularFile(pm);
  if (pmStat) profileMarkers.set(portMarkerInfo.profile, { marker: pm, mtimeMs: pmStat.mtimeMs });
}
if (repo && runtimeDir) {
  const searchRoot = path.resolve(repo, runtimeDir);
  if (fs.existsSync(searchRoot)) {
    for (const item of findProfileMarkers(searchRoot, 3)) {
      const itemStat = statOwnedRegularFile(item.marker);
      if (itemStat) profileMarkers.set(item.profile, { marker: item.marker, mtimeMs: itemStat.mtimeMs });
    }
  }
}

if (!portMarkerPath && profileMarkers.size === 0) {
  process.stdout.write(JSON.stringify({ cleared: [], kept: [] }));
  process.exit(0);
}

// Fail closed if process or port census cannot run cleanly.
let portListeners = [];
if (cdpPort) {
  const lsof = cp.spawnSync('lsof', ['-nP', '-iTCP:' + cdpPort, '-t'], { encoding: 'utf8', timeout: 10000 });
  if (lsof.error || (lsof.status !== 0 && lsof.status !== 1)) {
    process.stdout.write(JSON.stringify({ cleared: [], kept: ['lsof-unavailable'] }));
    process.exit(0);
  }
  portListeners = (lsof.stdout || '').split(/\s+/).filter(Boolean);
}

const ps = cp.spawnSync('ps', ['-axww', '-o', 'pid=,args='], { encoding: 'utf8', timeout: 10000 });
if (ps.error || ps.status !== 0) {
  process.stdout.write(JSON.stringify({ cleared: [], kept: ['ps-unavailable'] }));
  process.exit(0);
}
const psLines = (ps.stdout || '').split('\n').filter(Boolean);

// Mirror @farmslot/adapter-web validation-process-ownership.cjs exact-profile matching
// so unquoted profile paths containing spaces are matched in full without truncation.
function commandHasExactProfile(command, target) {
  for (const needle of [
    '--user-data-dir=' + target,
    '--user-data-dir="' + target + '"',
    "--user-data-dir='" + target + "'",
    '--user-data-dir ' + target,
    '--user-data-dir "' + target + '"',
    "--user-data-dir '" + target + "'",
  ]) {
    let offset = command.indexOf(needle);
    while (offset !== -1) {
      const before = offset === 0 ? '' : command[offset - 1];
      const after = command[offset + needle.length] || '';
      if ((!before || /\s/u.test(before)) && (!after || /\s/u.test(after))) return true;
      offset = command.indexOf(needle, offset + 1);
    }
  }
  return false;
}

function profileHasLiveProcess(profilePath) {
  const candidates = [...new Set([path.resolve(profilePath), safeRealpath(profilePath)])];
  return psLines.some((line) => candidates.some((candidate) => commandHasExactProfile(line, candidate)));
}

const now = Date.now();
const SUPERVISOR_RESERVATION_WINDOW_MS = 120000;
const supervisorActive =
  cdpPort !== null &&
  psLines.some(
    (line) =>
      line.includes('validation-launch-supervisor') &&
      new RegExp('(?:^|\\s)' + cdpPort + '(?:$|\\s)', 'u').test(line),
  );
const portMarkerInvalid = Boolean(portMarkerPath && (!portMarkerInfo || !portMarkerInfo.valid));
const hasFreshSupervisorReservation =
  Boolean(portMarkerInfo && portMarkerInfo.valid && portMarkerInfo.lease) &&
  now - portMarkerInfo.mtimeMs < SUPERVISOR_RESERVATION_WINDOW_MS;
const hasFreshPortMarker =
  Boolean(portMarkerInfo) && now - portMarkerInfo.mtimeMs < freshMarkerGraceMs;
const portBusyOrReserved =
  portListeners.length > 0 ||
  supervisorActive ||
  hasFreshSupervisorReservation ||
  hasFreshPortMarker ||
  portMarkerInvalid;

const cleared = [];
const kept = [];

for (const [profile, entry] of profileMarkers.entries()) {
  const tiedToBusyPort =
    portBusyOrReserved &&
    (portMarkerInvalid ||
      Boolean(portMarkerInfo && portMarkerInfo.valid && portMarkerInfo.profile === profile));
  const isFreshProfileMarker = now - entry.mtimeMs < freshMarkerGraceMs;
  if (tiedToBusyPort || isFreshProfileMarker || profileHasLiveProcess(profile)) {
    kept.push(entry.marker);
    continue;
  }
  try {
    fs.unlinkSync(entry.marker);
    cleared.push(entry.marker);
  } catch (error) {
    if (error && error.code !== 'ENOENT') kept.push(entry.marker);
  }
}

if (portMarkerPath) {
  const profileBusy =
    portMarkerInfo && portMarkerInfo.valid && portMarkerInfo.profile
      ? profileHasLiveProcess(portMarkerInfo.profile)
      : false;
  if (portBusyOrReserved || profileBusy) {
    kept.push(portMarkerPath);
  } else {
    try {
      fs.unlinkSync(portMarkerPath);
      cleared.push(portMarkerPath);
    } catch (error) {
      if (error && error.code !== 'ENOENT') kept.push(portMarkerPath);
    }
  }
}

process.stdout.write(JSON.stringify({ cleared, kept }));
`;

export interface ClearBrowserQuarantineOptions {
  runtimeDir?: string;
  quarantineRoot?: string;
  freshMarkerGraceMs?: number;
  exec?: typeof execOnSlot;
  hasActiveLease?: () => Promise<boolean>;
}

/**
 * Clear stale detached-browser quarantine markers during slot prepare when
 * neither the slot's CDP port nor the quarantined browser profile is held by
 * any live process (and no active runtime capability lease owns the browser).
 * Fails closed on any unreadable process/port census.
 */
export async function clearStaleBrowserQuarantineMarkers(
  vars: SlotVars,
  opts: ClearBrowserQuarantineOptions = {},
): Promise<string[]> {
  const configuredPort = vars.resourceVars?.cdp_port;
  const cdpPort = configuredPort && /^\d+$/.test(configuredPort) ? configuredPort : undefined;
  if (!cdpPort && (!vars.remoteRepo || !opts.runtimeDir)) return [];

  const hasActiveLease = opts.hasActiveLease
    ? await opts.hasActiveLease()
    : await slotHasActiveBrowserLease(vars.slotId);
  if (hasActiveLease) return [];

  const payload = {
    markerName: BROWSER_DETACHED_LAUNCH_UNPROVEN_FILENAME,
    quarantinePrefix: BROWSER_VALIDATION_QUARANTINE_PREFIX,
    quarantineRoot: opts.quarantineRoot ?? null,
    freshMarkerGraceMs: opts.freshMarkerGraceMs ?? 30_000,
    cdpPort: cdpPort ?? null,
    repo: vars.remoteRepo || null,
    runtimeDir: opts.runtimeDir ?? null,
  };
  const execute = opts.exec ?? execOnSlot;
  const result = await execute(
    vars,
    farmNodeCommand(
      `-e ${shellQuote(CLEAR_QUARANTINE_SCRIPT)} ${shellQuote(JSON.stringify(payload))}`,
      vars,
    ),
    { cwd: '/', timeout: 15_000, selectNodeSupport: false },
  );
  if (result.exitCode !== 0) return [];
  try {
    const parsed = JSON.parse(result.stdout.trim() || '{}') as {
      cleared?: unknown;
      kept?: unknown;
    };
    const cleared = Array.isArray(parsed.cleared)
      ? parsed.cleared.filter((item): item is string => typeof item === 'string')
      : [];
    if (cleared.length > 0) {
      console.log(
        `[browser-session] ${vars.slotId}: cleared ${cleared.length} stale browser quarantine marker(s)`,
      );
    }
    return cleared;
  } catch {
    // Unparseable census output fails closed: keep markers rather than assuming no browser runs.
    return [];
  }
}

async function slotHasActiveBrowserLease(slotId: string): Promise<boolean> {
  const { getRuntimeCapabilityRegistry } = await import('../methods/runtime-capabilities.js');
  const { leases } = await getRuntimeCapabilityRegistry().settledStatus(slotId);
  return leases.some(
    (lease) =>
      lease.state === 'acquired' ||
      Boolean(lease.keepWarmUntil) ||
      Boolean(lease.providerCleanupDeferred),
  );
}

export async function reapAndClearSlotBrowserSession(
  vars: SlotVars,
  runtimeDir: string,
  step: (phase: string, detail: string) => void,
): Promise<void> {
  const { reapSlotBrowserSession } = await import('./browser-session-reap.js');
  const browserSurvivors = await reapSlotBrowserSession(vars);
  if (browserSurvivors) throw new Error(browserSurvivors);
  const clearedQuarantine = await clearStaleBrowserQuarantineMarkers(vars, { runtimeDir });
  if (clearedQuarantine.length > 0) {
    step('preflight', `Cleared ${clearedQuarantine.length} stale browser quarantine marker(s)`);
  }
}
