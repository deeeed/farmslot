import path from 'node:path';

import { runnerLaunchDir } from '../../../../scripts/lib/runner-runtime.cjs';

/**
 * Python assignment of `roots`, given `home`: the node's Claude home, then the homes this slot's
 * sandboxed blind trials ran with (blind-git.py `blind_claude_home`).
 */
export function claudeHomeRoots(repo: string): string {
  const runtime = path.posix.dirname(path.posix.dirname(runnerLaunchDir(repo)));
  return `roots = [Path(os.environ.get('CLAUDE_CONFIG_DIR') or str(home / '.claude'))] + sorted(Path(${JSON.stringify(runtime)}).expanduser().glob('.blind-claude/*'))`;
}
