// The orphan reconciler\x27s runless workspace census: verifies that only tmux, declared
// slot resources, and genuinely idle interactive shell panes can share a quiet checkout,
// while non-interactive shells, unknown PIDs, and unusable cwd captures keep the hold.
import assert from 'node:assert/strict';
import test from 'node:test';

import { processInSlotRepoReason, UNREADABLE_CENSUS_REASON } from './cleanup-hold.js';
import {
  parseUsableRunlessCwds,
  type RunlessCensus,
  runlessCensusOccupant,
} from './slot-teardown.js';

const REPO = '/slots/mini-1';
const started = 'Sun Nov 29 10:00:00 2026';
const ps = (...rows: Array<[pid: number, ppid: number, pgid: number, command: string]>) =>
  rows
    .map(([pid, ppid, pgid, command]) => `${pid} ${ppid} ${pgid} ${started} ${command}`)
    .join('\n');
const lsof = (...cwds: Array<[pid: number, cwd: string]>) =>
  cwds.map(([pid, cwd]) => `p${pid}\nn${cwd}`).join('\n');
const census = (overrides: Partial<RunlessCensus>): RunlessCensus => ({
  repo: REPO,
  panes: [],
  processes: ps([1, 0, 1, '/sbin/launchd'], [50, 1, 50, 'tmux']),
  cwds: lsof([1, '/'], [50, REPO]),
  residentPids: [],
  ...overrides,
});

test('a checkout with only tmux, an idle interactive shell pane and declared resources is quiet', () => {
  assert.equal(runlessCensusOccupant(census({})), null);
  assert.equal(
    runlessCensusOccupant(
      census({
        panes: [{ paneId: '%3', panePid: '60', paneCurrentCommand: 'zsh' }],
        processes: ps(
          [50, 1, 50, 'tmux'],
          [60, 50, 60, '-zsh'],
          [70, 1, 70, 'node'],
          [71, 70, 70, 'node'],
        ),
        cwds: lsof([60, REPO], [70, REPO], [71, `${REPO}/app`]),
        residentPids: [70],
      }),
    ),
    null,
  );
  assert.equal(
    runlessCensusOccupant(
      census({
        panes: [{ paneId: '%3', panePid: '60', paneCurrentCommand: 'bash' }],
        processes: ps([50, 1, 50, 'tmux'], [60, 50, 60, '/bin/bash -il']),
        cwds: lsof([60, REPO]),
      }),
    ),
    null,
  );
});

test('a pane is exempt only as a childless interactive shell (never a childless shell script)', () => {
  const pane = { paneId: '%4', panePid: '60', paneCurrentCommand: 'bash' };
  for (const processes of [
    ps([60, 50, 60, 'vim']), // a non-shell command launched as the pane process
    ps([60, 50, 60, '-zsh'], [61, 60, 61, 'make']), // a shell running a job
    ps([60, 50, 60, 'bash -c while true; do :; done']), // childless non-interactive shell loop
    ps([60, 50, 60, '/bin/sh ./scripts/build.sh']), // childless shell executing a script file
    ps([50, 1, 50, 'tmux']), // the pane process has no readable identity
  ])
    assert.match(
      runlessCensusOccupant(census({ panes: [pane], processes, cwds: lsof([60, REPO]) })) ?? '',
      /Pane %4 in the checkout is not an idle shell/,
    );
  assert.match(
    runlessCensusOccupant(
      census({
        panes: [{ paneId: '%4', panePid: '60', paneCurrentCommand: 'node' }],
        processes: ps([60, 50, 60, '-zsh']),
        cwds: lsof([60, REPO]),
      }),
    ) ?? '',
    /Pane %4 in the checkout is not an idle shell/,
  );
});

test('a process in the checkout keeps the hold, and so does one the process sample missed', () => {
  assert.equal(
    runlessCensusOccupant(
      census({ processes: ps([80, 1, 80, 'sleep 60']), cwds: lsof([80, `${REPO}/src`]) }),
    ),
    processInSlotRepoReason('80'),
  );
  // Started between the ps and lsof observations: no identity, never evidence of exit.
  assert.equal(runlessCensusOccupant(census({ cwds: lsof([90, REPO]) })), UNREADABLE_CENSUS_REASON);
  // Outside the checkout, a sibling path with the same prefix is not inside it.
  assert.equal(runlessCensusOccupant(census({ cwds: lsof([90, `${REPO}-old`]) })), null);
});

test('an empty or failed lsof cwd capture keeps the hold and preserves diagnostics', () => {
  const emptyExit1 = parseUsableRunlessCwds({
    exitCode: 1,
    stdout: '',
    stderr: 'lsof: status error on cwd: Permission denied\n',
  });
  assert.equal(emptyExit1.ok, false);
  assert.match(emptyExit1.reason, /no usable cwd records.*Permission denied/);

  const emptyExit0 = runlessCensusOccupant(census({ cwds: '', cwdsExitCode: 0 }));
  assert.match(emptyExit0 ?? '', /no usable cwd records/);

  const failedExit2 = runlessCensusOccupant(
    census({ cwds: lsof([1, '/']), cwdsExitCode: 2, cwdsStderr: 'lsof: illegal option' }),
  );
  assert.match(failedExit2 ?? '', /failed with exit 2.*illegal option/);

  // Empty process table is never treated as quiet either.
  assert.equal(runlessCensusOccupant(census({ processes: '' })), UNREADABLE_CENSUS_REASON);
});

test('the host daemons every slot shares do not occupy the checkout that started them', () => {
  const daemon = (command: string, ppid = 1, pgid = 80) =>
    runlessCensusOccupant(
      census({ processes: ps([80, ppid, pgid, command]), cwds: lsof([80, REPO]) }),
    );
  assert.equal(daemon('/sdk/platform-tools/adb -L tcp:5037 fork-server server --reply-fd 4'), null);
  assert.equal(daemon('/opt/homebrew/bin/watchman --foreground --logfile=/tmp/log'), null);
  const held = processInSlotRepoReason('80');
  assert.equal(daemon('adb logcat', 40), held);
  assert.equal(daemon('adb logcat', 1, 40), held);
  assert.equal(daemon('adb logcat -f ./device.log'), held, 'a detached client');
  assert.equal(daemon('watchman -p -j'), held);
  assert.equal(daemon('vim /sdk/platform-tools/adb'), held);
  assert.equal(daemon('node server.js'), held);
});
