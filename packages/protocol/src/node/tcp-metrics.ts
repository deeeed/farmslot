import { execFile } from 'node:child_process';

import type { NodeTcpMetrics, NodeTcpSnapshot } from '../contracts/slots.js';

export type TcpCommandRunner = (command: string, args: readonly string[]) => Promise<string>;

// One kernel socket census per minute, shared by concurrent gauge/RPC reads.
const CADENCE_MS = 60_000;
const TIMEOUT_MS = 2_000;
const MAX_BYTES = 8 * 1024 * 1024;
const cache = new Map<string, { at: number; pending: Promise<NodeTcpMetrics> }>();

const runCommand: TcpCommandRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: MAX_BYTES },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

export function formatTcpSnapshotDetail(tcp: NodeTcpSnapshot): string {
  const owners =
    tcp.topProcesses
      .map((owner) => `${owner.command} pid ${owner.pid}: ${owner.connections}`)
      .join(', ') || 'unavailable';
  if (tcp.pcbCount !== undefined) {
    return `${tcp.total} kernel TCP PCBs (${tcp.established} ESTABLISHED + ${tcp.timeWait} TIME_WAIT observed via lsof), ephemeral range ${tcp.ephemeralCapacity}; top owners: ${owners}`;
  }
  return `${tcp.total} connections (${tcp.established} ESTABLISHED + ${tcp.timeWait} TIME_WAIT), ephemeral range ${tcp.ephemeralCapacity}; top owners: ${owners}`;
}

function parseDarwinPcbCount(output: string): number | null {
  const trimmed = output.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const count = Number(trimmed);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function resolveDarwinFallbackTcpMetrics(
  range: string,
  lsofOutput: string,
  pcbCountRaw: string | null,
): NodeTcpMetrics {
  const partial = parseDarwinLsofTcpMetrics(range, lsofOutput);
  // Surface pressure alerts immediately if the current-user lsof subset already breaches thresholds.
  if (partial.severity === 'warning' || partial.severity === 'critical') {
    return partial;
  }
  const pcbCount = pcbCountRaw === null ? null : parseDarwinPcbCount(pcbCountRaw);
  // net.inet.tcp.pcbcount counts all kernel TCP PCBs across all users and states (including
  // TIME_WAIT), so max(lsof.total, pcbCount) is a sound upper bound with zero false greens.
  if (pcbCount !== null) {
    const total = Math.max(partial.total, pcbCount);
    const severity =
      total >= partial.criticalThreshold
        ? 'critical'
        : total >= partial.warningThreshold
          ? 'warning'
          : 'ok';
    return {
      ...partial,
      total,
      pcbCount,
      severity,
    };
  }
  const partialOwners =
    partial.topProcesses
      .map((owner) => `${owner.command} pid ${owner.pid}: ${owner.connections}`)
      .join(', ') || 'unavailable';
  return {
    severity: 'unknown',
    partial: true,
    established: partial.established,
    timeWait: partial.timeWait,
    total: partial.total,
    ephemeralFirst: partial.ephemeralFirst,
    ephemeralLast: partial.ephemeralLast,
    ephemeralCapacity: partial.ephemeralCapacity,
    warningThreshold: partial.warningThreshold,
    criticalThreshold: partial.criticalThreshold,
    topProcesses: partial.topProcesses,
    error: `Partial TCP census via lsof (${partial.total} observed: ${partial.established} ESTABLISHED + ${partial.timeWait} TIME_WAIT, ephemeral range ${partial.ephemeralCapacity}; partial top owners: ${partialOwners}); kernel TIME_WAIT table unavailable without elevated privileges`,
    collectedAt: partial.collectedAt,
  };
}

function parseEphemeralRange(range: string): [number, number] {
  const ports = range.trim().split(/\s+/).map(Number);
  const [ephemeralFirst, ephemeralLast] = ports;
  if (
    ports.length !== 2 ||
    !ports.every((port) => Number.isInteger(port) && port > 0 && port <= 65535) ||
    ephemeralLast < ephemeralFirst
  )
    throw new Error('TCP ephemeral port range is unreadable');
  return [ephemeralFirst, ephemeralLast];
}

function buildTcpSnapshot(
  ephemeralFirst: number,
  ephemeralLast: number,
  established: number,
  timeWait: number,
  owners: Map<number, { pid: number; command: string; connections: number }>,
): NodeTcpSnapshot {
  const total = established + timeWait;
  const ephemeralCapacity = ephemeralLast - ephemeralFirst + 1;
  const warningThreshold = Math.ceil(ephemeralCapacity * 0.5);
  const criticalThreshold = Math.ceil(ephemeralCapacity * 0.8);
  return {
    established,
    timeWait,
    total,
    ephemeralFirst,
    ephemeralLast,
    ephemeralCapacity,
    warningThreshold,
    criticalThreshold,
    severity:
      total >= criticalThreshold ? 'critical' : total >= warningThreshold ? 'warning' : 'ok',
    topProcesses: [...owners.values()]
      .sort((a, b) => b.connections - a.connections || a.pid - b.pid)
      .slice(0, 5),
    collectedAt: new Date().toISOString(),
  };
}

/** Counts are a conservative port-pressure signal, not unique occupied local ports. */
export function parseTcpMetrics(
  platform: 'darwin' | 'linux',
  range: string,
  sockets: string,
  processes = '',
): NodeTcpSnapshot {
  const [ephemeralFirst, ephemeralLast] = parseEphemeralRange(range);
  const names = new Map(
    processes.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      return match ? [[Number(match[1]), match[2].split('/').at(-1) ?? 'unknown'] as const] : [];
    }),
  );
  const owners = new Map<number, { pid: number; command: string; connections: number }>();
  let established = 0;
  let timeWait = 0;
  let pidColumn = -1;
  let headerFound = platform === 'linux';
  for (const line of sockets.split('\n')) {
    if (platform === 'darwin' && line.trim().startsWith('Proto ')) {
      pidColumn = line
        .replace(/Local Address|Foreign Address/g, 'Address')
        .trim()
        .split(/\s+/)
        .indexOf('pid');
      headerFound = pidColumn >= 0;
      continue;
    }
    const fields = line.trim().split(/\s+/);
    if (
      platform === 'linux' &&
      line.trim() &&
      (fields.length < 5 ||
        !/^[A-Z][A-Z0-9-]*$/.test(fields[0]) ||
        !/^\d+$/.test(fields[1]) ||
        !/^\d+$/.test(fields[2]))
    )
      throw new Error('TCP socket table is unreadable');
    const state = platform === 'darwin' ? fields[5] : fields[0];
    if (state === 'ESTABLISHED' || state === 'ESTAB') established++;
    else if (state === 'TIME_WAIT' || state === 'TIME-WAIT') timeWait++;
    else continue;
    const pids =
      platform === 'darwin'
        ? [Number(fields[pidColumn])]
        : [...new Set([...line.matchAll(/pid=(\d+)/g)].map((match) => Number(match[1])))];
    for (const pid of pids) {
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      const owner = owners.get(pid) ?? {
        pid,
        command:
          names.get(pid) ??
          (platform === 'linux' ? /\("([^"]+)"/.exec(line)?.[1] : undefined) ??
          'unknown',
        connections: 0,
      };
      owner.connections++;
      owners.set(pid, owner);
    }
  }
  if (!headerFound) throw new Error('TCP socket table is unreadable');
  return buildTcpSnapshot(ephemeralFirst, ephemeralLast, established, timeWait, owners);
}

/** Fallback parser for macOS `lsof -nP -iTCP` when unprivileged `netstat` returns empty output. */
export function parseDarwinLsofTcpMetrics(range: string, lsofOutput: string): NodeTcpSnapshot {
  const [ephemeralFirst, ephemeralLast] = parseEphemeralRange(range);
  const owners = new Map<number, { pid: number; command: string; connections: number }>();
  const seenSockets = new Set<string>();
  const seenOwnerSockets = new Set<string>();
  let established = 0;
  let timeWait = 0;
  let headerFound = false;
  let pidColumn = 1;
  let deviceColumn = -1;
  let nameColumn = -1;
  for (const line of lsofOutput.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(/\s+/);
    if (!headerFound) {
      if (fields[0] === 'COMMAND' && fields.includes('PID') && fields.includes('NAME')) {
        pidColumn = fields.indexOf('PID');
        deviceColumn = fields.indexOf('DEVICE');
        nameColumn = fields.indexOf('NAME');
        headerFound = true;
      }
      continue;
    }
    const isEstablished = /\(ESTABLISHED\)\s*$/.test(trimmed);
    const isTimeWait = !isEstablished && /\(TIME_WAIT\)\s*$/.test(trimmed);
    if (!isEstablished && !isTimeWait) continue;
    const rawDevice = deviceColumn >= 0 ? fields[deviceColumn] : undefined;
    const socketKey =
      rawDevice && /^0x[0-9a-f]+$/i.test(rawDevice)
        ? rawDevice.toLowerCase()
        : fields.slice(nameColumn >= 0 ? nameColumn : 0).join(' ');
    if (!seenSockets.has(socketKey)) {
      seenSockets.add(socketKey);
      if (isEstablished) established++;
      else timeWait++;
    }
    const pid = Number(fields[pidColumn]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const ownerSocketKey = `${pid}:${socketKey}`;
    if (seenOwnerSockets.has(ownerSocketKey)) continue;
    seenOwnerSockets.add(ownerSocketKey);
    const command = fields[0] || 'unknown';
    const owner = owners.get(pid) ?? { pid, command, connections: 0 };
    owner.connections++;
    owners.set(pid, owner);
  }
  if (!headerFound) throw new Error('TCP socket table is unreadable');
  return buildTcpSnapshot(ephemeralFirst, ephemeralLast, established, timeWait, owners);
}

export function collectTcpMetrics(
  platform = process.platform,
  runner: TcpCommandRunner = runCommand,
  now = Date.now(),
): Promise<NodeTcpMetrics> {
  const existing = cache.get(platform);
  if (existing && now - existing.at < CADENCE_MS) return existing.pending;
  const pending = (async (): Promise<NodeTcpMetrics> => {
    try {
      if (platform !== 'darwin' && platform !== 'linux')
        throw new Error('TCP metrics platform unsupported');
      if (platform === 'darwin') {
        const rangePromise = runner('/usr/sbin/sysctl', [
          '-n',
          'net.inet.ip.portrange.first',
          'net.inet.ip.portrange.last',
        ]);
        const netstatPromise = runner('/usr/sbin/netstat', ['-anv', '-p', 'tcp']).then(
          (stdout) => ({ ok: true as const, stdout }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        const psPromise = runner('/bin/ps', ['-axo', 'pid=,comm=']).then(
          (stdout) => stdout,
          () => '',
        );
        const [range, netstat, processes] = await Promise.all([
          rangePromise,
          netstatPromise,
          psPromise,
        ]);
        if (netstat.ok) {
          try {
            return parseTcpMetrics('darwin', range, netstat.stdout, processes);
          } catch (error) {
            if (!(error instanceof Error) || error.message !== 'TCP socket table is unreadable') {
              throw error;
            }
          }
        }
        const [lsofOutput, pcbCountRaw] = await Promise.all([
          runner('/usr/sbin/lsof', ['-nP', '-iTCP']),
          runner('/usr/sbin/sysctl', ['-n', 'net.inet.tcp.pcbcount']).then(
            (stdout) => stdout,
            () => null,
          ),
        ]);
        return resolveDarwinFallbackTcpMetrics(range, lsofOutput, pcbCountRaw);
      }
      const [range, sockets] = await Promise.all([
        runner('cat', ['/proc/sys/net/ipv4/ip_local_port_range']),
        runner('ss', ['-Htanp']),
      ]);
      return parseTcpMetrics('linux', range, sockets, '');
    } catch (error) {
      // Missing tools, timeout and output overflow are unknown health, never a healthy zero.
      return {
        severity: 'unknown',
        error: (error instanceof Error ? error.message : String(error)).slice(0, 200),
        collectedAt: new Date().toISOString(),
      };
    }
  })();
  cache.set(platform, { at: now, pending });
  return pending;
}
