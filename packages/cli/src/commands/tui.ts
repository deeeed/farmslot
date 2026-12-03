import type { Command } from 'commander';

import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import type { GatewayConnection } from '../gateway-client.js';
import type { ChatLaunchRequest, Surface } from '../tui/app.js';
import type { ChatPiTuiExitReason, ChatPiTuiOptions } from '../tui/chat-pi-tui.js';
import { createPrepareTracker, type PrepareTracker } from '../tui/prepare-tracker.js';

export interface TuiShellRuntime {
  renderApp: (props: {
    connection: GatewayConnection;
    gatewayUrl: string;
    initialSurface: Surface;
    prepareTracker: PrepareTracker;
    onLaunchChat: (request: ChatLaunchRequest) => void;
  }) => Promise<void>;
  launchChat: (options: ChatPiTuiOptions) => Promise<ChatPiTuiExitReason | void>;
}

/**
 * Run the `farmslot tui` Ink shell and cleanly hand off terminal ownership to the single
 * `@earendil-works/pi-tui` chat client whenever the operator attaches or creates a chat,
 * remounting Ink on the previous surface once the operator detaches.
 */
export async function runTuiShell(
  connection: GatewayConnection,
  gatewayUrl: string,
  runtime?: Partial<TuiShellRuntime>,
): Promise<void> {
  const renderApp: TuiShellRuntime['renderApp'] =
    runtime?.renderApp ??
    (async (props) => {
      // Dynamic imports keep React/Ink out of every non-TUI invocation.
      const [{ render }, { App }, react] = await Promise.all([
        import('ink'),
        import('../tui/app.js'),
        import('react'),
      ]);
      const instance = render(react.createElement(App, props), { exitOnCtrlC: false });
      await instance.waitUntilExit();
    });

  const launchChat: TuiShellRuntime['launchChat'] =
    runtime?.launchChat ??
    (async (options) => {
      const { runChatTui } = await import('../tui/chat-pi-tui.js');
      return runChatTui(options);
    });

  const prepareTracker = createPrepareTracker(connection);
  try {
    let resumeSurface: Surface = 'fleet';
    while (true) {
      let pendingChat: ChatLaunchRequest | null = null;
      await renderApp({
        connection,
        gatewayUrl,
        initialSurface: resumeSurface,
        prepareTracker,
        onLaunchChat: (request) => {
          pendingChat = request;
          resumeSurface = request.returnSurface;
        },
      });
      if (!pendingChat) break;
      const req: ChatLaunchRequest = pendingChat;
      const outcome = await launchChat({
        connection,
        gatewayUrl,
        initialSession: req.initialSession,
        sessions: req.sessions,
        copilot: req.copilot,
        initialFocusCopilot: req.initialFocusCopilot,
        initialCreateNew: req.initialCreateNew,
        slotFilter: req.slotFilter,
        slotBySessionKey: req.slotBySessionKey,
      });
      // Process termination signals (SIGTERM / SIGINT) exit the shell cleanly instead of remounting Ink.
      if (outcome?.reason === 'signal') break;
    }
  } finally {
    prepareTracker.dispose();
  }
}

export function registerTuiCommand(program: Command): void {
  program
    .command('tui')
    .description(
      'Interactive operator TUI (fleet, backlog, runs, roadmap/map, decisions/decide, recovery/fix, prepare/prep)',
    )
    .action(async (_: unknown, cmd: Command) => {
      const { client, output, target } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      // Ink needs raw-mode stdin as well as a TTY stdout.
      if (emit.machine || !process.stdin.isTTY) {
        emit.fail(
          Object.assign(new Error('The TUI requires an interactive terminal.'), {
            code: 'TUI_REQUIRES_TTY',
            userAction:
              'Run `farmslot tui` from an interactive terminal, or use the typed commands (`farmslot fleet status --json`, `farmslot backlog list --json`, …) for machine access.',
          }),
        );
        return;
      }
      // Ink only mounts after connect resolves, so its in-App `connecting…`
      // line can't cover the connect wait itself. Acknowledge on stderr up front
      // so a slow/unreachable gateway doesn't leave the TUI silent.
      const notifyTty = process.stderr.isTTY ?? false;
      if (notifyTty) process.stderr.write(`connecting to ${target.url}…`);
      try {
        const connection = await client.connect();
        if (notifyTty) process.stderr.write('\r\x1b[K');
        try {
          await runTuiShell(connection, target.url);
        } finally {
          // The command owns the connection: close on every exit path
          // (q, Ctrl+C via Ink, render failure), not just the q handler.
          connection.close();
        }
      } catch (err) {
        if (notifyTty) process.stderr.write('\r\x1b[K');
        emit.fail(err);
      }
    });
}
