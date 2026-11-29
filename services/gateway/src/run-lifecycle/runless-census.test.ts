import assert from 'node:assert/strict';
import test from 'node:test';

import { processInSlotRepoReason, UNREADABLE_CENSUS_REASON } from './cleanup-hold.js';
import { type RunlessCensus, runlessCensusOccupant } from './slot-teardown.js';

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

test('a checkout with only tmux, an idle shell pane and declared resources is quiet', () => {
  assert.equal(runlessCensusOccupant(census({})), null);
  assert.equal(
    runlessCensusOccupant(
      census({
        panes: [{ paneId: '%3', panePid: '60' }],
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
});

test('a pane is exempt only as a childless shell', () => {
  const pane = { paneId: '%4', panePid: '60' };
  for (const processes of [
    ps([60, 50, 60, 'vim']), // a non-shell command launched as the pane process
    ps([60, 50, 60, '-zsh'], [61, 60, 61, 'make']), // a shell running a job
    ps([50, 1, 50, 'tmux']), // the pane process has no readable identity
  ])
    assert.match(
      runlessCensusOccupant(census({ panes: [pane], processes, cwds: lsof([60, REPO]) })) ?? '',
      /Pane %4 in the checkout is not an idle shell/,
    );
});

test('a process in the checkout keeps the hold, and so does one the process sample missed', () => {
  assert.equal(
    runlessCensusOccupant(
      census({ processes: ps([80, 1, 80, 'sleep']), cwds: lsof([80, `${REPO}/src`]) }),
    ),
    processInSlotRepoReason('80'),
  );
  // Started between the ps and lsof observations: no identity, never evidence of exit.
  assert.equal(runlessCensusOccupant(census({ cwds: lsof([90, REPO]) })), UNREADABLE_CENSUS_REASON);
  // Outside the checkout, a sibling path with the same prefix is not inside it.
  assert.equal(runlessCensusOccupant(census({ cwds: lsof([90, `${REPO}-old`]) })), null);
});
