// doctor-nodes-plan.ts: which node differences `farmslot doctor --nodes --fix` may repair, and the
// commands each repair runs. Nothing here runs anything.
import {
  type GatewayDoctorCheck,
  type GatewayDoctorResult,
  type GatewayDoctorSection,
  nodeParityActionRefusal,
  type NodeParityFixAction,
} from '@farmslot/protocol';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';
import { shellQuote, shellQuoteArg } from '@farmslot/recipe-cli/harness';

/** The `node-parity` answer, limited to one machine when asked. */
export interface NodeParityView {
  label: string;
  /** The nodes covered: every connected one, or the machine asked for while it is connected. */
  machines: string[];
  connected: string[];
  /** The connected nodes whose setup could be read: what each check compared. */
  compared: string[];
  checks: GatewayDoctorCheck[];
  summary: GatewayDoctorResult['summary'];
}

export interface PlannedAction {
  check: string;
  detail: string;
  action: NodeParityFixAction;
  /** Shell form of what runs, for display. */
  command: string;
}

export interface ManualItem {
  check: string;
  machine: string;
  detail: string;
  reason: string;
  hint: string;
}

export interface NodeFixPlan {
  actions: PlannedAction[];
  manual: ManualItem[];
}

export interface RemoteCommand {
  command: 'ssh' | 'scp';
  args: string[];
}

const oldGateway = () =>
  Object.assign(new Error('This gateway does not say which node each difference is on.'), {
    code: 'GATEWAY_OUTDATED',
    userAction:
      'update the gateway with `farmslot gateway deploy` on its host, or run `farmslot doctor --nodes` and apply its commands by hand',
  });

export function summarizeChecks(checks: GatewayDoctorCheck[]): GatewayDoctorResult['summary'] {
  const count = (matches: (check: GatewayDoctorCheck) => boolean) => checks.filter(matches).length;
  return {
    ok: count(({ ok, warn }) => ok && !warn),
    warn: count(({ ok, warn }) => ok && Boolean(warn)),
    fail: count(({ ok }) => !ok),
  };
}

/** One check as it stands for `machine`: passing when only other nodes fail it. */
function checkFor(check: GatewayDoctorCheck, machine: string): GatewayDoctorCheck {
  if (check.ok) return check;
  const fixes = check.fixes?.filter((fix) => fix.machine === machine) ?? [];
  const [own] = fixes;
  if (own) return { ...check, detail: own.detail, hint: own.hint, fixes };
  return { id: check.id, label: check.label, ok: true, detail: `${machine} matches` };
}

/** A client that plans or filters by machine needs a gateway that reports per-node fixes. */
export function parityView(
  section: GatewayDoctorSection | undefined,
  machine?: string,
): NodeParityView {
  if (!section?.machines) throw oldGateway();
  const { label, machines } = section;
  if (section.checks.some((check) => !check.ok && !check.fixes?.length)) throw oldGateway();
  const failed = new Set(section.checks.filter(({ ok }) => !ok).map(({ id }) => id));
  const compared = machines.filter((name) => !failed.has(`probe:${name}`));
  const view = (covered: string[], checks: GatewayDoctorCheck[]): NodeParityView => ({
    label,
    machines: covered,
    connected: machines,
    compared,
    checks,
    summary: summarizeChecks(checks),
  });
  if (machine === undefined) return view(machines, section.checks);
  if (!machines.includes(machine)) return view([], []);
  const probe = section.checks.find((check) => check.id === `probe:${machine}`);
  // A node without slots has its build, CLI login and own reports checked, but no slot setup.
  if (section.checks.some(({ id }) => id === `slotless:${machine}`)) {
    const own = [
      'slotless',
      'worker-cli',
      'native-host-skew',
      'gateway-native-host',
      'capture-stream',
    ];
    const covered = ['build-sha', ...own.map((name) => `${name}:${machine}`)];
    return view(
      [machine],
      section.checks
        .filter(({ id }) => covered.includes(id))
        .map((check) => checkFor(check, machine)),
    );
  }
  // An unprobed node was never compared, so nothing else may be reported about it, except what it
  // said about its own captures and its worker CLI login, and the host the gateway runs there.
  const checks = probe
    ? [
        probe,
        ...section.checks.filter(({ id }) =>
          ['capture-stream', 'worker-cli', 'gateway-native-host'].some(
            (name) => id === `${name}:${machine}`,
          ),
        ),
      ]
    : section.checks
        .filter(({ id }) => !id.startsWith('probe:'))
        .map((check) => checkFor(check, machine));
  return view([machine], checks);
}

/** A mistyped or disconnected machine must not read as one without differences. */
export function assertMachineCovered(view: NodeParityView, machine: string | undefined): void {
  if (machine === undefined || view.machines.includes(machine)) return;
  throw Object.assign(new Error(`No connected node is named ${machine}.`), {
    code: 'USAGE_ERROR',
    userAction: `choose one of: ${view.connected.join(', ') || '(no node is connected)'}`,
  });
}

const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];

/** Quotes a path for a remote shell, which still has to expand a leading `~`. */
const remotePath = (value: string) =>
  value.startsWith('~/') ? `~/${shellQuote(value.slice(2))}` : shellQuote(value);

const ssh = (host: string, command: string): RemoteCommand => ({
  command: 'ssh',
  args: [...SSH_OPTIONS, host, command],
});

/** The ssh/scp calls of an action, in order; none for a node deploy, which the gateway runs. */
export function remoteCommands(action: NodeParityFixAction): RemoteCommand[] {
  const refusal = nodeParityActionRefusal(action);
  if (refusal) throw new Error(`Refusing ${action.kind} on ${action.machine}: ${refusal}`);
  switch (action.kind) {
    case 'copy-file': {
      const { relativePath: file, secret, sourceHost, targetHost } = action;
      const dir = remotePath(`~/${file.slice(0, file.lastIndexOf('/'))}`);
      return [
        // The fingerprint can come from the node's environment while its file is missing or blank.
        ssh(sourceHost, `grep -q '[^[:space:]]' ${remotePath(`~/${file}`)}`),
        ssh(targetHost, `mkdir -p ${secret ? '-m 700 ' : ''}${dir}`),
        {
          command: 'scp',
          args: [...SSH_OPTIONS, '-3p', `${sourceHost}:${file}`, `${targetHost}:${file}`],
        },
      ];
    }
    case 'corepack-enable': {
      const bin = remotePath(action.binDir);
      // A non-interactive SSH shell does not have this Node on its PATH.
      return [
        ssh(
          action.targetHost,
          `PATH=${bin}:"$PATH" corepack enable --install-directory ${bin} yarn`,
        ),
      ];
    }
    case 'skills-sync': {
      const at = remotePath(action.skillsDir);
      if (action.clone) {
        const source = shellQuote(`${action.baselineHost}:${action.baselineDir}`);
        return [ssh(action.targetHost, `git clone ${source} ${at}`)];
      }
      // The node may have changed since the check, and again during the fetch.
      const clean = `changes=$(git -C ${at} status --porcelain --untracked-files=normal) && { test -z "$changes" || { echo "the checkout has local changes" >&2; exit 3; }; }`;
      return [
        ssh(
          action.targetHost,
          `${clean} && git -C ${at} fetch origin && ${clean} && git -C ${at} checkout ${action.sha}`,
        ),
      ];
    }
    case 'node-deploy':
      return [];
  }
}

function displayCommand(action: NodeParityFixAction): string {
  if (action.kind === 'node-deploy')
    return `farmslot node deploy ${action.machine} --instance ${action.instance}`;
  return remoteCommands(action)
    .map(({ command, args }) => [command, ...args.map(shellQuoteArg)].join(' '))
    .join(' && ');
}

/** Pool hosts are named from the gateway's side, where a loopback one means the gateway itself. */
function loopbackRefusal(action: NodeParityFixAction, gatewayIsLocal: boolean): string | null {
  if (gatewayIsLocal || action.kind === 'node-deploy') return null;
  const hosts = [
    action.targetHost,
    ...(action.kind === 'copy-file' ? [action.sourceHost] : []),
    ...(action.kind === 'skills-sync' && action.clone ? [action.baselineHost] : []),
  ];
  const loopback = hosts.find((host) => isLoopbackHost(host.replace(/^.*@/, '')));
  return loopback ? `${loopback} is the gateway's own address; run this on the gateway host` : null;
}

/** Split the failing checks into actions to run, in check order, and items left to an operator. */
export function planNodeFixes(
  checks: GatewayDoctorCheck[],
  { gatewayIsLocal }: { gatewayIsLocal: boolean },
): NodeFixPlan {
  const actions: PlannedAction[] = [];
  const manual: ManualItem[] = [];
  for (const { id: check, fixes = [] } of checks) {
    for (const fix of fixes) {
      const { machine, detail, hint } = fix;
      const reason =
        'manualReason' in fix
          ? fix.manualReason
          : fix.action.machine !== machine
            ? 'the action names another machine'
            : (nodeParityActionRefusal(fix.action) ?? loopbackRefusal(fix.action, gatewayIsLocal));
      if ('manualReason' in fix || reason !== null)
        manual.push({ check, machine, detail, reason: reason ?? '', hint });
      else actions.push({ check, detail, action: fix.action, command: displayCommand(fix.action) });
    }
  }
  // A deploy restarts the node service, so it goes after the repairs over SSH.
  const deploys = ({ action }: PlannedAction) => Number(action.kind === 'node-deploy');
  actions.sort((left, right) => deploys(left) - deploys(right));
  return { actions, manual };
}
