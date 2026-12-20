import path from 'node:path';

import { runnerLaunchDir } from '../../../../scripts/lib/runner-runtime.cjs';

/**
 * Python assignment of `roots`, given `home`, `os`, `re` and `Path`: the node's Claude home and,
 * for a sandboxed blind trial only, that trial's own home (blind-git.py `blind_claude_home`).
 * Without `runId` the trial is the one this checkout is isolated for, as its Git config records.
 */
export function claudeHomeRoots(repo: string, runId?: string): string {
  const runtime = path.posix.dirname(path.posix.dirname(runnerLaunchDir(repo)));
  const config = path.posix.join(repo, '.git/config');
  const trial = runId
    ? JSON.stringify(runId)
    : `(re.findall(r'^\\s*blindRun = ([\\w-]+)$', Path(${JSON.stringify(config)}).read_text(errors='replace'), re.M) or [''])[-1] if os.path.isfile(${JSON.stringify(config)}) else ''`;
  return `trial = ${trial}; roots = [Path(os.environ.get('CLAUDE_CONFIG_DIR') or str(home / '.claude'))] + (sorted(Path(${JSON.stringify(runtime)}).glob('.blind-claude/' + trial + '-*')) if trial else [])`;
}
