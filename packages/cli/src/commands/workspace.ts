import type { Command } from 'commander';

import { dim, green } from '../colors.js';
import { detectRunners } from '../onboarding/prereqs.js';
import {
  initWorkspaceState,
  resolveWorkspace,
  withWorkspaceLock,
  type WorkspaceState,
} from '../onboarding/workspace.js';
import { OutputContext } from '../output.js';

interface WorkspaceInitOptions {
  sourceMode: 'local' | 'git';
  source: string;
  binDir?: string;
  homeDir?: string;
}

export function registerWorkspaceCommand(program: Command): void {
  const workspace = program
    .command('workspace')
    .description('Workspace layout management (used by install.sh)');

  workspace
    .command('init')
    .description('Initialize workspace dirs, state.json, and the machine pool file (idempotent)')
    .requiredOption('--source-mode <mode>', "install source: 'local' checkout or 'git' URL")
    .requiredOption(
      '--source <pathOrUrl>',
      'local checkout path or git URL farmslot was installed from',
    )
    .option('--bin-dir <path>', 'directory holding the farmslot PATH symlink')
    .option(
      '--home-dir <path>',
      'machine-level home for gateway profiles/auth/logs (persisted FARMSLOT_HOME)',
    )
    .action((opts: WorkspaceInitOptions, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      if (opts.sourceMode !== 'local' && opts.sourceMode !== 'git') {
        output.error(`--source-mode must be 'local' or 'git', got '${opts.sourceMode}'`);
        process.exit(1);
      }
      const ws = resolveWorkspace();
      if (!ws) {
        output.error('FARMSLOT_WORKSPACE is not set — workspace init is run by install.sh');
        process.exit(1);
      }

      const source: WorkspaceState['source'] =
        opts.sourceMode === 'local'
          ? { mode: 'local', path: opts.source }
          : { mode: 'git', url: opts.source };
      let init;
      try {
        init = withWorkspaceLock(
          ws,
          () =>
            initWorkspaceState(ws, {
              source,
              binDir: opts.binDir,
              homeDir: opts.homeDir,
            }),
          { source },
        );
      } catch (err) {
        output.error(
          `workspace init failed: ${err instanceof Error ? err.message : String(err)} — fix the named file (state: ${ws.statePath}) and re-run install.sh`,
        );
        process.exit(1);
      }
      const { state, poolCreated } = init;
      const machine = state.machine;
      const poolRelPath = state.pool_file;
      if (!output.json) {
        output.write(
          poolCreated
            ? `${green('created')} ${poolRelPath} ${dim(`(machine ${machine})`)}\n`
            : `${dim('exists')} ${poolRelPath} — left untouched\n`,
        );
      }

      const runners = detectRunners().filter((r) => r.status === 'authenticated');
      if (output.json) {
        output.writeJson({
          workspace: ws.root,
          machine,
          pool_file: poolRelPath,
          pool_created: poolCreated,
          authenticated_runners: runners.map((r) => r.name),
        });
      } else {
        output.write(`${green('workspace ready')} ${dim(ws.root)}\n`);
      }
      if (runners.length === 0) {
        output.error(
          'no authenticated agent runner found (sign in to one of: claude, codex, cursor-agent, grok)',
        );
        process.exit(1);
      }
    });
}
