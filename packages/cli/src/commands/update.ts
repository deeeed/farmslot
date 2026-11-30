import type { Command } from 'commander';

import type { FleetStatusResult } from '@farmslot/protocol';

import { bold, dim, green, red } from '../colors.js';
import { GatewayClient, GatewayConnectionError, GatewayRpcError } from '../gateway-client.js';
import { loadProfiles, storedProfileCredential } from '../gateway-profiles.js';
import { systemServiceHost } from '../gateway-service.js';
import { runDoctor } from '../onboarding/doctor.js';
import { farmslotUpdate } from '../onboarding/update.js';
import { resolveWorkspace } from '../onboarding/workspace.js';
import { OutputContext } from '../output.js';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Slots of `machine` holding a run on the local gateway serving `port`, from its fleet snapshot
 * (bounded by the fleet's slots), read with a stored profile for that gateway. Null when no
 * profile reaches it, the gateway does not answer, or its snapshot is stale: the node redeploy
 * then waits.
 */
async function localBusySlots(port: number, machine: string): Promise<number | null> {
  const profiles = loadProfiles();
  for (const [name, profile] of Object.entries(profiles.gateways)) {
    if (!URL.canParse(profile.url)) continue;
    const url = new URL(profile.url);
    if (!LOOPBACK.has(url.hostname) || Number(url.port) !== port) continue;
    const credential = storedProfileCredential(name, profile);
    if (!credential) continue;
    const client = new GatewayClient({ url: profile.url, timeout: 10_000, credential });
    try {
      const { fleet } = await client.call<FleetStatusResult>('fleet.status', {});
      if (fleet.stale) return null;
      return fleet.slots.filter((slot) => slot.machine === machine && slot.currentRunId).length;
    } catch (error) {
      // Unreachable or refused: the slots are unknown, which defers the redeploy.
      if (error instanceof GatewayConnectionError || error instanceof GatewayRpcError) return null;
      throw error;
    }
  }
  return null;
}

export function registerUpdateCommand(program: Command): void {
  program
    .command('update')
    .description('Update the workspace farmslot clone, apply pool migrations, re-sync packs')
    .action(async (_: unknown, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const ws = resolveWorkspace();
      if (!ws) {
        output.error('no workspace found — set FARMSLOT_WORKSPACE or run install.sh');
        process.exit(1);
      }
      const infos: string[] = [];
      try {
        const result = await farmslotUpdate(
          ws,
          {
            step: (label, detail) => {
              if (!output.json) {
                output.write(`${green('[OK]')} ${label}${detail ? dim(`  ${detail}`) : ''}\n`);
              }
            },
            info: (msg) => {
              infos.push(msg);
              if (!output.json) output.write(`${dim(msg)}\n`);
            },
            childOutputToStderr: output.json,
          },
          systemServiceHost(),
          localBusySlots,
        );

        // Every onboarding command ends with doctor.
        const report = await runDoctor(ws);
        if (output.json) {
          output.writeJson({ ...result, notes: infos, doctor: report });
        } else {
          output.write(
            `\n${bold('update complete')} ${dim(`${result.branch} @ ${result.commit}`)}\n` +
              `  migrations: ${result.migrationsApplied.length ? result.migrationsApplied.join(', ') : 'none'}\n` +
              `  packs re-synced: ${result.packsSynced.length ? result.packsSynced.join(', ') : 'none'}\n` +
              `  services restarted: ${result.restarted.length ? result.restarted.join(', ') : 'none'}\n` +
              result.pending.map((note) => `  ${dim(`pending: ${note}`)}\n`).join(''),
          );
          output.write(`\n${bold('doctor')}\n`);
          for (const section of report.sections) {
            for (const check of section.checks) {
              if (!check.ok) {
                output.write(
                  `${red('[FAIL]')} ${section.title}: ${check.name}${check.detail ? dim(`  ${check.detail}`) : ''}\n`,
                );
              }
            }
          }
          output.write(
            report.ok
              ? `${green('doctor: all checks passed')}\n`
              : `${red('doctor: checks failed')}\n`,
          );
        }
        if (!report.ok) process.exit(1);
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}
