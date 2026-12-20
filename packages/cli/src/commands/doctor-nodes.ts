import type { Command } from 'commander';

import type { GatewayDoctorParams, GatewayDoctorResult } from '@farmslot/protocol';

import { bold, dim, green, red, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter, isMachineMode, okEnvelope } from '../envelope.js';
import type { DoctorSection } from '../onboarding/doctor.js';
import type { OutputContext } from '../output.js';
import { withProgress } from '../progress.js';

const NODE_PARITY_TIMEOUT_MS = 60_000;

export function writeDoctorSections(output: OutputContext, sections: DoctorSection[]): void {
  for (const section of sections) {
    output.write(`${bold(section.title)}\n`);
    for (const check of section.checks) {
      const mark = !check.ok ? red('[FAIL]') : check.warn ? yellow('[WARN]') : green('[OK]');
      output.write(`  ${mark} ${check.name}${check.detail ? dim(`  ${check.detail}`) : ''}\n`);
      if ((!check.ok || check.warn) && check.hint)
        for (const fix of check.hint.split('\n')) output.write(`         ${dim(`fix: ${fix}`)}\n`);
    }
  }
}

export function writeDoctorVerdict(
  output: OutputContext,
  ok: boolean,
  passed: string,
  failed: string,
): void {
  output.write(ok ? `\n${green(passed)}\n` : `\n${red(failed)}\n`);
}

/** `farmslot doctor --nodes`: the gateway's `node-parity` section; exits 1 when a node differs. */
export async function renderNodeParity(cmd: Command, output: OutputContext): Promise<void> {
  try {
    if (
      cmd.args.length ||
      Object.keys(cmd.opts()).some(
        (name) => name !== 'nodes' && cmd.getOptionValueSource(name) === 'cli',
      )
    )
      throw new Error('--nodes checks the connected nodes; run it without a checkout or options.');
    const { client } = resolveContext(cmd, { timeout: NODE_PARITY_TIMEOUT_MS });
    const params: GatewayDoctorParams = { sectionId: 'node-parity' };
    const result = await withProgress(
      'Comparing nodes',
      () => client.call<GatewayDoctorResult>('gateway.doctor', params),
      !isMachineMode(output),
    );
    const sections = result.sections.map(({ label, checks }) => ({
      title: label,
      checks: checks.map(({ label: name, ok, warn, detail, hint }) => ({
        name,
        ok,
        warn,
        detail,
        hint,
      })),
    }));
    const ok = result.summary.fail === 0;
    if (isMachineMode(output)) {
      const envelope = okEnvelope('doctor', { ok, sections });
      output.writeJson(ok ? envelope : { ...envelope, exitCode: 1 });
    } else {
      writeDoctorSections(output, sections);
      writeDoctorVerdict(output, ok, 'nodes match', 'nodes differ');
    }
    if (!ok) process.exitCode = 1;
  } catch (error) {
    createEmitter(output, cmd).fail(error);
  }
}
