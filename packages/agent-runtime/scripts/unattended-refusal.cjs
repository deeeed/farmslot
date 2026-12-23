'use strict';
// An unattended run has nobody to answer a refused completion (ADR-064 Amendment 6), so the
// refusal itself ends the run as `blocked`, with its cause as the reason. It does so only when
// the worker has nothing left to try.

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const { checklistFullyChecked } = require('./mark-io.cjs');

/** The refusal text, trimmed to what fits a signal reason. */
function refusalReason(captured) {
  const text = captured.join('').trim();
  return text.length > 1500 ? `${text.slice(0, 1500)}…` : text;
}

/**
 * Install the exit hook that ends this unattended run if its completion is refused.
 * `isRecoverable` is read at exit: whether the refusal was only over proof the worker can refresh.
 */
function endUnattendedRunOnRefusal({ taskDir, taskPath, markScript, isRecoverable }) {
  const captured = [];
  const inherited = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    captured.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return inherited(chunk, ...rest);
  };
  process.on('exit', (code) => {
    if (code === 0) return;
    // Read the checklist now, not when this hook was installed: `complete
    // --mark-last` ticks its final row after that point, and every standard
    // template finishes that way. Sampling early left a fully marked run
    // looking unfinished, so an acceptance refusal it could never clear would
    // have parked it — the F6 stall, rebuilt.
    //
    // A refusal ends the run only when every step is marked: the worker has
    // nothing left to try and the trial is scored as a refusal (F6, run
    // 8cb5aea2). With steps outstanding it is the ordinary kind — a premature
    // complete, a missing artifact it can still write — and ending the run
    // there abandons a worker that was still working (GLM eval 4cba5c2f).
    if (!checklistFullyChecked(taskPath)) return;
    // Stale proof is that ordinary kind too, even with every row checked: the evidence is
    // there and the refusal names the mark or rerun that settles it (ext-48422 reran its
    // unchanged recipe after marking the proof row). A worker that stops here instead is
    // still ended by the gateway's idle handling.
    if (isRecoverable()) {
      inherited(
        'This refusal does not end the run: refresh the proof as it says, then run ' +
          `${path.join(taskDir, 'mark')} complete again.\n`,
      );
      return;
    }
    const ended = spawnSync(
      process.execPath,
      [
        markScript,
        taskDir,
        '--checklist',
        path.basename(taskPath),
        'blocked',
        '--reason',
        refusalReason(captured) || 'completion was refused and this run has no operator',
      ],
      { encoding: 'utf8' },
    );
    inherited(
      ended.status === 0
        ? 'This run has no operator, so the refusal above ended it: the signal is blocked with ' +
            'that reason.\n'
        : `This run has no operator and ending it failed: ${
            ended.stderr || ended.error?.message || `exit ${ended.status}`
          }\n`,
    );
  });
}

module.exports = { endUnattendedRunOnRefusal };
