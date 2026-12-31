// Runs the gateway service's launchd job for real, but under a throwaway label and LaunchAgents
// directory, so a proof never touches an installed gateway.
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

import {
  gatewayServiceLabel,
  type ServiceHost,
  systemServiceHost,
} from '../../../packages/cli/src/gateway-service.js';

import type { Reaper } from './isolated-stack.mjs';

export interface ProofLaunchd {
  host: ServiceHost;
  /** `launchctl print` of the proof's job. */
  print(): string;
  bootout(): void;
}

/** Stands in for the `dev` instance; `label` is the job launchd really runs. */
export function proofLaunchd(dir: string, label: string, reaper: Reaper): ProofLaunchd {
  const system = systemServiceHost();
  const job = `gui/${system.uid}/${label}`;
  if (system.launchctl(['print', job]).status === 0)
    throw new Error(`${job} is already loaded, by another run of this proof`);
  const host: ServiceHost = {
    ...system,
    launchAgentsDir: path.join(dir, 'LaunchAgents'),
    launchctl: (args) => {
      // `enable` would leave the throwaway label in launchd's database; a new label is enabled.
      if (args[0] === 'enable') return { status: 0, stdout: '', stderr: '' };
      if (args[0] !== 'bootstrap')
        return system.launchctl(args.map((arg) => arg.replace(gatewayServiceLabel('dev'), label)));
      reaper.command(['launchctl', 'bootout', job], { PATH: process.env.PATH });
      const plist = path.join(dir, `${label}.plist`);
      execFileSync('cp', [args[2] ?? '', plist]);
      execFileSync('plutil', ['-replace', 'Label', '-string', label, plist]);
      return system.launchctl(['bootstrap', args[1] ?? '', plist]);
    },
  };
  return {
    host,
    print: () => system.launchctl(['print', job]).stdout,
    bootout: () => void spawnSync('launchctl', ['bootout', job]),
  };
}
