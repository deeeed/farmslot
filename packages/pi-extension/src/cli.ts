import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  type EnvRecord,
  resolvePiExtensionProfile,
  SUBAGENT_ENV_VAR,
  SUBAGENT_FLAG_NAME,
} from './profile.js';

export interface PiExtensionCliIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface PiExtensionCliOptions {
  env?: EnvRecord;
  packageRoot?: string;
  piBinary?: string;
  io?: PiExtensionCliIO;
  execPiInstall?: (command: string, args: string[]) => number;
}

export function resolvePackageRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, '..');
}

export function resolveExtensionEntryPath(packageRoot: string = resolvePackageRoot()): string {
  return path.join(packageRoot, 'dist', 'extension.js');
}

export function buildPiExtensionArgs(options: {
  extensionPath?: string;
  subagent?: boolean;
}): string[] {
  const extensionPath = options.extensionPath ?? resolveExtensionEntryPath();
  const args = ['-e', extensionPath];
  if (options.subagent) {
    args.push(`--${SUBAGENT_FLAG_NAME}`);
  }
  return args;
}

/** POSIX-safe single-argument quoting for shell display in `print-args`. */
export function shellQuoteArg(value: string): string {
  if (/^[a-zA-Z0-9_./:=+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function defaultExecPiInstall(command: string, args: string[]): number {
  const result = spawnSync(command, args, { stdio: 'inherit', shell: false });
  return result.status ?? 1;
}

function usageText(): string {
  return [
    'Usage: farmslot-pi-extension <command> [options]',
    '',
    'Commands:',
    '  path                               Print the resolved extension entry path for `pi -e`',
    '  print-args [--subagent] [--json]   Print shell-quoted (or JSON argv) `pi` flags for A/B evals',
    '  profile [--json]                   Print active PI_EXTENSION_PROFILE metadata',
    '  install [--local] [--dry-run]      Install this package into pi settings (`pi install`)',
    '',
    'Environment:',
    `  ${SUBAGENT_ENV_VAR}=1               Opt in to the bounded read-only farmslot_explore subagent`,
  ].join('\n');
}

export function runPiExtensionCli(
  argv: readonly string[],
  options: PiExtensionCliOptions = {},
): number {
  const io: PiExtensionCliIO = options.io ?? {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  };
  const env = options.env ?? process.env;
  const packageRoot = options.packageRoot ?? resolvePackageRoot();
  const extensionPath = resolveExtensionEntryPath(packageRoot);

  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    io.stdout(usageText());
    return 0;
  }

  switch (command) {
    case 'path': {
      io.stdout(extensionPath);
      return 0;
    }

    case 'print-args': {
      const subagent = rest.includes('--subagent');
      const args = buildPiExtensionArgs({ extensionPath, subagent });
      if (rest.includes('--json')) {
        io.stdout(JSON.stringify(args));
      } else {
        io.stdout(args.map(shellQuoteArg).join(' '));
      }
      return 0;
    }

    case 'profile': {
      const subagentFlag = rest.includes('--subagent');
      const profile = resolvePiExtensionProfile(env, subagentFlag);
      if (rest.includes('--json')) {
        io.stdout(JSON.stringify(profile, null, 2));
      } else {
        io.stdout(
          `${profile.variant} (harnessProfile=${profile.harnessProfile}, version=${profile.version}, subagent=${profile.capabilities.boundedExploreSubagent ? 'on' : 'off'})`,
        );
      }
      return 0;
    }

    case 'install': {
      const local = rest.includes('--local') || rest.includes('-l');
      const dryRun = rest.includes('--dry-run');
      const piBinary = options.piBinary?.trim() || 'pi';
      const piArgs = ['install', packageRoot, ...(local ? ['--local'] : [])];
      if (dryRun) {
        io.stdout([piBinary, ...piArgs].map(shellQuoteArg).join(' '));
        return 0;
      }
      const runInstall = options.execPiInstall ?? defaultExecPiInstall;
      return runInstall(piBinary, piArgs);
    }

    default: {
      io.stderr(`Unknown command "${command}".\n\n${usageText()}`);
      return 2;
    }
  }
}
