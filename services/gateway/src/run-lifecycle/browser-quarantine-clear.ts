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
const CLEAR_LOCK_STALE_MS = 60000;

const KNOWN_PROFILE_SUBPATHS = [
  '',
  'browser-profile',
  'chrome-profile',
  path.join('runtime-launch', 'chrome-profile'),
  path.join('runtime-relaunch', 'chrome-profile'),
  path.join('runtime-launch', 'browser-profile'),
  path.join('runtime-relaunch', 'browser-profile'),
];

function safeRealpath(target) {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

function isWithinDir(targetReal, rootReal) {
  return targetReal === rootReal || targetReal.startsWith(rootReal + path.sep);
}

function statOwnedRegularFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  if (uid !== null && stat.uid !== uid) return null;
  return stat;
}

function sameFileIdentity(file, expected) {
  const stat = statOwnedRegularFile(file);
  return Boolean(
    stat &&
      stat.dev === expected.dev &&
      stat.ino === expected.ino &&
      stat.mtimeMs === expected.mtimeMs &&
      stat.ctimeMs === expected.ctimeMs,
  );
}

function isPidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return Boolean(error && error.code === 'ESRCH');
  }
}

// Mirror @farmslot/adapter-web chrome-args.cjs validationPortQuarantineRoot ownership/mode checks.
function validateQuarantineRoot(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return 'absent';
  if (stat.isSymbolicLink() || !stat.isDirectory()) return 'invalid';
  if (uid !== null && stat.uid !== uid) return 'invalid';
  if ((stat.mode & 0o777) !== 0o700) return 'invalid';
  return 'valid';
}

// Mirror @farmslot/adapter-web chrome-args.cjs readValidationPortQuarantine validation.
function readPortMarker(file, expectedPort) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      (uid !== null && stat.uid !== uid) ||
      stat.size <= 0 ||
      stat.size > 4096 ||
      (stat.mode & 0o777) !== 0o600
    ) {
      return { valid: false, mtimeMs: stat.mtimeMs };
    }
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (
      parsed.schemaVersion !== 1 ||
      parsed.port !== expectedPort ||
      typeof parsed.profile !== 'string' ||
      (parsed.lease !== undefined &&
        (typeof parsed.lease !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed.lease)))
    ) {
      return { valid: false, mtimeMs: stat.mtimeMs };
    }
    return {
      valid: true,
      profile: path.resolve(parsed.profile),
      lease: parsed.lease ?? null,
      dev: stat.dev,
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
    };
  } catch {
    return { valid: false, mtimeMs: Date.now() };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function hasPendingPortReservation(qRoot, port) {
  let entries;
  try { entries = fs.readdirSync(qRoot); } catch { return true; }
  const prefix = '.port-' + port + '.';
  return entries.some((name) => name.startsWith(prefix) && name.endsWith('.pending'));
}

function tryCreateClearLock(lockPath) {
  let fd;
  try {
    fd = fs.openSync(
      lockPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n', 'utf8');
    return true;
  } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function reclaimStaleClearLock(lockPath) {
  const stat = statOwnedRegularFile(lockPath);
  if (!stat) return false;
  let ownerPid = null;
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      if (Number.isInteger(parsed.pid)) ownerPid = parsed.pid;
    } else if (/^\d+$/u.test(raw)) {
      ownerPid = Number(raw);
    }
  } catch {}
  const expired = Date.now() - stat.mtimeMs >= CLEAR_LOCK_STALE_MS;
  if (!expired && !isPidDead(ownerPid)) return false;
  if (!sameFileIdentity(lockPath, stat)) return false;
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'ENOENT');
  }
}

function acquireClearLock(qRoot, port) {
  const lockPath = path.join(qRoot, '.port-' + port + '.clear.lock');
  const first = tryCreateClearLock(lockPath);
  if (first === true) return lockPath;
  if (first === false && reclaimStaleClearLock(lockPath)) {
    if (tryCreateClearLock(lockPath) === true) return lockPath;
  }
  return null;
}

function run() {
  let clearLockPath = null;
  try {
    const slotRootReal = repo && fs.existsSync(repo) ? safeRealpath(repo) : null;
    const qRoot = quarantineRoot
      ? safeRealpath(quarantineRoot)
      : uid !== null
        ? path.join(safeRealpath('/tmp'), quarantinePrefix + uid)
        : null;

    let portMarkerPath = null;
    let portMarkerInfo = null;
    if (cdpPort && qRoot) {
      const rootState = validateQuarantineRoot(qRoot);
      if (rootState === 'invalid') {
        return { cleared: [], kept: ['invalid-quarantine-root'] };
      }
      if (rootState === 'valid') {
        const candidate = path.join(qRoot, 'port-' + cdpPort + '.json');
        if (fs.lstatSync(candidate, { throwIfNoEntry: false })) {
          // Serialize against concurrent cleaners so portMarkerPath stays intact as an
          // EEXIST fence against writeValidationPortQuarantine until census + unlink finish.
          clearLockPath = acquireClearLock(qRoot, cdpPort);
          if (!clearLockPath) {
            return { cleared: [], kept: ['clear-lock-busy'] };
          }
          portMarkerPath = candidate;
          portMarkerInfo = readPortMarker(candidate, cdpPort);
        }
      }
    }

    const profileBelongsToSlot = (profileDir) => {
      if (!slotRootReal) return true;
      return isWithinDir(safeRealpath(profileDir), slotRootReal);
    };

    const portMarkerForeignProfile = Boolean(
      portMarkerInfo &&
        portMarkerInfo.valid &&
        portMarkerInfo.profile &&
        !profileBelongsToSlot(portMarkerInfo.profile),
    );

    const profileMarkers = new Map();
    const addProfileMarker = (profileDir) => {
      if (!profileBelongsToSlot(profileDir)) return;
      const originalPath = path.resolve(profileDir);
      const resolvedReal = safeRealpath(profileDir);
      if (profileMarkers.has(resolvedReal)) return;
      const marker = path.join(resolvedReal, markerName);
      const stat = statOwnedRegularFile(marker);
      if (stat) {
        profileMarkers.set(resolvedReal, {
          marker,
          originalPath,
          dev: stat.dev,
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
        });
      }
    };
    if (portMarkerInfo && portMarkerInfo.valid && portMarkerInfo.profile && !portMarkerForeignProfile) {
      addProfileMarker(portMarkerInfo.profile);
    }
    if (repo && runtimeDir) {
      const searchRoot = path.resolve(repo, runtimeDir);
      for (const subpath of KNOWN_PROFILE_SUBPATHS) {
        addProfileMarker(subpath ? path.join(searchRoot, subpath) : searchRoot);
      }
    }

    if (!portMarkerPath && profileMarkers.size === 0) {
      return { cleared: [], kept: [] };
    }

    // Fail closed if process or port census cannot run cleanly.
    let portListeners = [];
    if (cdpPort) {
      const lsof = cp.spawnSync('lsof', ['-nP', '-iTCP:' + cdpPort, '-t'], { encoding: 'utf8', timeout: 10000 });
      if (lsof.error || (lsof.status !== 0 && lsof.status !== 1)) {
        return { cleared: [], kept: ['lsof-unavailable'] };
      }
      portListeners = (lsof.stdout || '').split(/\s+/).filter(Boolean);
    }

    const ps = cp.spawnSync('ps', ['-axww', '-o', 'pid=,args='], { encoding: 'utf8', timeout: 10000 });
    if (ps.error || ps.status !== 0) {
      return { cleared: [], kept: ['ps-unavailable'] };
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

    function profileHasLiveProcess(profilePath, extraPath) {
      const candidates = [
        ...new Set([
          path.resolve(profilePath),
          safeRealpath(profilePath),
          ...(extraPath ? [path.resolve(extraPath)] : []),
        ]),
      ];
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
    const pendingWriteActive =
      Boolean(cdpPort && qRoot && portMarkerPath) && hasPendingPortReservation(qRoot, cdpPort);
    const portMarkerInvalid = Boolean(portMarkerPath && (!portMarkerInfo || !portMarkerInfo.valid));
    const hasFreshSupervisorReservation =
      Boolean(portMarkerInfo && portMarkerInfo.valid && portMarkerInfo.lease) &&
      now - portMarkerInfo.mtimeMs < SUPERVISOR_RESERVATION_WINDOW_MS;
    const hasFreshPortMarker =
      Boolean(portMarkerInfo) && now - portMarkerInfo.mtimeMs < freshMarkerGraceMs;
    const portBusyOrReserved =
      portListeners.length > 0 ||
      supervisorActive ||
      pendingWriteActive ||
      hasFreshSupervisorReservation ||
      hasFreshPortMarker ||
      portMarkerInvalid ||
      portMarkerForeignProfile;

    const cleared = [];
    const kept = [];

    const portProfileReal =
      portMarkerInfo && portMarkerInfo.valid && portMarkerInfo.profile
        ? safeRealpath(portMarkerInfo.profile)
        : null;

    // Remove profile markers while portMarkerPath still acts as an EEXIST fence on the port.
    for (const [profileReal, entry] of profileMarkers.entries()) {
      const tiedToBusyPort =
        portBusyOrReserved &&
        (portMarkerInvalid || (portProfileReal !== null && portProfileReal === profileReal));
      const isFreshProfileMarker = now - entry.mtimeMs < freshMarkerGraceMs;
      if (
        tiedToBusyPort ||
        isFreshProfileMarker ||
        profileHasLiveProcess(profileReal, entry.originalPath) ||
        !sameFileIdentity(entry.marker, entry)
      ) {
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
      const stillSameInode =
        Boolean(portMarkerInfo && portMarkerInfo.valid) &&
        sameFileIdentity(portMarkerPath, portMarkerInfo);
      const pendingBeforeUnlink =
        Boolean(cdpPort && qRoot) && hasPendingPortReservation(qRoot, cdpPort);
      if (portBusyOrReserved || profileBusy || !stillSameInode || pendingBeforeUnlink) {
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

    return { cleared, kept };
  } finally {
    if (clearLockPath) {
      try { fs.unlinkSync(clearLockPath); } catch {}
    }
  }
}

process.stdout.write(JSON.stringify(run()));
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
 * Fails closed on any unreadable process/port census or invalid marker metadata.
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
