import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { expandHome, farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { AddError } from './add.js';

/**
 * The one instance home an update refreshes and restarts: an explicit FARMSLOT_HOME (as CLI
 * startup honors it), else the install-time home, else the default.
 */
export function updateHome(homeDir: string | undefined): string {
  const explicit = process.env.FARMSLOT_HOME?.trim();
  if (explicit) return expandHome(explicit);
  return homeDir ? expandHome(homeDir) : farmslotHome();
}

/**
 * Task pinning refuses the mutable installer clone, so tasks run install.sh's immutable snapshot
 * (`<home>/code/bin/farmslot`): rebuild it at the clone's revision through the same producer
 * (scripts/lib/cli-snapshot.sh). A clone from before that helper has no snapshot to refresh.
 */
export function refreshTaskCliSnapshot(
  clone: string,
  home: string,
  stdio: 'inherit' | [number, number, number],
  progress: { step(label: string, detail?: string): void },
): void {
  const helper = join(clone, 'scripts', 'lib', 'cli-snapshot.sh');
  if (!existsSync(helper)) return;
  const result = spawnSync(
    'bash',
    ['-c', 'source "$1" && farmslot_cli_snapshot "$2" "$3"', '_', helper, clone, home],
    { cwd: clone, stdio },
  );
  if (result.error)
    throw new AddError(`task CLI snapshot failed to start: ${result.error.message}`);
  if (result.status !== 0)
    throw new AddError(`task CLI snapshot for ${clone} exited ${result.status}`);
  progress.step('task CLI snapshot refreshed', join(home, 'code', 'bin', 'farmslot'));
}
