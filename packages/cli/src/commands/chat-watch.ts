import type { Command } from 'commander';

import {
  describeNativeSessionWatch,
  Methods,
  NATIVE_PR_WATCH_TRIGGERS,
  NATIVE_RUN_WATCH_DEFAULT_STATES,
  NATIVE_SESSION_WATCH_LIMITS,
  type NativeSessionListResult,
  type NativeSessionPrWatchTrigger,
  type NativeSessionRunWatchState,
  type NativeSessionWatch,
  type NativeSessionWatchCancelResult,
  type NativeSessionWatchCreateParams,
  type NativeSessionWatchCreateResult,
  type NativeSessionWatchListResult,
  type NativeSessionWatchSpecInput,
  parseNativeWatchDuration,
} from '@farmslot/protocol';

import { dim, green } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import type { GatewayClient } from '../gateway-client.js';
import { nativeSessionClaimFromEnv } from '../native-session-attribution.js';

import { resolveChatTarget } from './chat-model.js';

export interface ChatWatchOptions {
  run?: string;
  pr?: string;
  after?: string;
  every?: string;
  maxTicks?: string;
  state?: string;
  on?: string;
  label?: string;
  prompt?: string;
  key?: string;
}

type SessionRef = { sessionId: string; executionNodeId: string };

function invalid(message: string, userAction: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_PARAMS', userAction });
}

const USAGE =
  'Pass exactly one of --run <id>, --pr <owner/repo#n>, --after <dur>, or --every <dur> --max-ticks <n>.';

function duration(raw: string, flag: string): number {
  const ms = parseNativeWatchDuration(raw);
  if (ms === undefined) throw invalid(`${flag} must be a duration like 30s, 5m, 2h`, USAGE);
  return ms;
}

function csv<T extends string>(raw: string | undefined): T[] | undefined {
  if (raw === undefined) return undefined;
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean) as T[];
}

/** Flags to a watch spec; the gateway validates ranges and run states. */
export function chatWatchSpec(opts: ChatWatchOptions): NativeSessionWatchSpecInput {
  const chosen = [opts.run, opts.pr, opts.after, opts.every].filter((v) => v !== undefined);
  if (chosen.length !== 1) throw invalid('Choose one watch trigger.', USAGE);
  if (opts.maxTicks !== undefined && opts.every === undefined)
    throw invalid('--max-ticks only applies to --every.', USAGE);
  if (opts.run !== undefined) {
    const states = csv<NativeSessionRunWatchState>(opts.state);
    return { kind: 'run', runId: opts.run.trim(), ...(states ? { states } : {}) };
  }
  if (opts.pr !== undefined) {
    const on = csv<NativeSessionPrWatchTrigger>(opts.on);
    return { kind: 'pr', pr: opts.pr.trim(), ...(on ? { on } : {}) };
  }
  if (opts.after !== undefined) return { kind: 'timer', afterMs: duration(opts.after, '--after') };
  const maxTicks = Number(opts.maxTicks);
  if (opts.maxTicks === undefined || !/^\d+$/u.test(opts.maxTicks.trim()))
    throw invalid(
      '--every needs --max-ticks <n>.',
      `Pass --max-ticks 1 to ${NATIVE_SESSION_WATCH_LIMITS.maxTicks}.`,
    );
  return { kind: 'interval', intervalMs: duration(opts.every!, '--every'), maxTicks };
}

/** An explicit target wins; inside a native session the session itself is the default. */
export async function resolveWatchSession(
  client: Pick<GatewayClient, 'call'>,
  target: string | undefined,
  node: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SessionRef> {
  if (target === undefined) {
    const claim = nativeSessionClaimFromEnv(env);
    if (!claim)
      throw invalid(
        'No target session.',
        'Pass a session name, UUID, or prefix, or run inside a Farmslot Chat session.',
      );
    return { sessionId: claim.sessionId, executionNodeId: node ?? claim.executionNodeId };
  }
  const inventory = await client.call<NativeSessionListResult>(
    Methods.NATIVE_SESSION_LIST,
    node ? { executionNodeId: node } : {},
  );
  return listedSession(inventory, target, node);
}

/** The listed session that a name, UUID or prefix stands for. */
export function listedSession(
  { sessions, unavailableExecutionNodes }: NativeSessionListResult,
  target: string,
  node: string | undefined,
): SessionRef {
  const { id, executionNodeId } = resolveChatTarget(sessions, target, {
    executionNodeId: node,
    unavailableExecutionNodes,
  });
  return { sessionId: id, executionNodeId };
}

export function renderWatch(watch: NativeSessionWatch): string {
  const due = watch.nextFireAt ? dim(` next ${watch.nextFireAt}`) : '';
  const label = watch.label ? ` ${watch.label}` : '';
  const reason = watch.lastReason ? dim(` (${watch.lastReason})`) : '';
  return `${watch.id} [${watch.state}]${label} ${describeNativeSessionWatch(watch)}${due}${reason}`;
}

function selectedNode(cmd: Command): string | undefined {
  const raw = cmd.optsWithGlobals().node;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

export function registerChatWatch(chat: Command): void {
  chat
    .command('watch [target]')
    .description(
      'Ask the gateway to wake a session later (run settles, PR settles, timer, or bounded interval) without blocking its turn',
    )
    .option(
      '--run <id>',
      `Wake when the run ends or needs a decision (default ${NATIVE_RUN_WATCH_DEFAULT_STATES.join('|')})`,
    )
    .option(
      '--state <list>',
      'Comma-separated run states for --run; done,failed,cancelled,archived ignores decisions',
    )
    .option('--pr <ref>', 'Wake on owner/repo#n: CI settles or merges by default, see --on')
    .option(
      '--on <list>',
      `Comma-separated PR triggers for --pr: ${NATIVE_PR_WATCH_TRIGGERS.join(',')} (default ci-settled,merged). The last three monitor the PR and keep waking on each new signal until it merges or closes`,
    )
    .option('--after <dur>', 'Wake once after a duration (30s, 5m, 2h)')
    .option('--every <dur>', 'Wake on an interval (min 30s); needs --max-ticks')
    .option('--max-ticks <n>', `Interval tick cap, 1 to ${NATIVE_SESSION_WATCH_LIMITS.maxTicks}`)
    .option('--label <text>', 'Short label shown in the wake message and Activity inspector')
    .option('--prompt <text>', 'Text appended to the wake message')
    .option('--key <key>', 'Idempotency key: repeating it returns the existing watch')
    .action(async (target: string | undefined, opts: ChatWatchOptions, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const watch = chatWatchSpec(opts);
        const ref = await resolveWatchSession(client, target, selectedNode(cmd));
        const params: NativeSessionWatchCreateParams = {
          ...ref,
          watch,
          ...(opts.label ? { label: opts.label } : {}),
          ...(opts.prompt ? { prompt: opts.prompt } : {}),
          ...(opts.key ? { idempotencyKey: opts.key } : {}),
        };
        const result = await client.call<NativeSessionWatchCreateResult>(
          Methods.NATIVE_SESSION_WATCH_CREATE,
          params,
        );
        if (emit.machine) return emit.ok(result);
        const verb = result.created ? green('Watching') : dim('Already watching');
        output.write(`${verb} ${renderWatch(result.watch)}\n`);
      } catch (error) {
        emit.fail(error);
      }
    });

  chat
    .command('watches [target]')
    .description('List gateway watches that will wake a session')
    .option('--all', 'Include fired, cancelled and expired watches')
    .action(async (target: string | undefined, opts: { all?: boolean }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const ref = await resolveWatchSession(client, target, selectedNode(cmd));
        const result = await client.call<NativeSessionWatchListResult>(
          Methods.NATIVE_SESSION_WATCH_LIST,
          { ...ref, ...(opts.all ? { includeInactive: true } : {}) },
        );
        if (emit.machine) return emit.ok(result);
        output.write(
          result.watches.length
            ? `${result.watches.map(renderWatch).join('\n')}\n`
            : `${dim('No watches.')}\n`,
        );
      } catch (error) {
        emit.fail(error);
      }
    });

  chat
    .command('unwatch <watchId>')
    .description('Cancel a gateway watch')
    .action(async (watchId: string, _opts: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await client.call<NativeSessionWatchCancelResult>(
          Methods.NATIVE_SESSION_WATCH_CANCEL,
          { watchId },
        );
        if (emit.machine) return emit.ok(result);
        output.write(`${green('Cancelled')} ${renderWatch(result.watch)}\n`);
      } catch (error) {
        emit.fail(error);
      }
    });
}
