// gateway-profile-commands.ts: `farmslot gateway add|remove|list|use`: named gateway profiles.
import type { Command } from 'commander';

import { bold, dim, green } from '../colors.js';
import {
  assertGatewayUrl,
  assertProfileName,
  type GatewayProfile,
  loadProfiles,
  loadProfilesOrExit,
  saveProfiles,
} from '../gateway-profiles.js';
import { OutputContext } from '../output.js';

/** Strip secrets for any output path — tokens never leave the store file. */
export function redactProfile(name: string, profile: GatewayProfile, active: string | undefined) {
  return {
    name,
    url: profile.url,
    active: name === active,
    authMode: profile.authMode ?? null,
    loggedIn: Boolean(profile.secret || profile.personSession),
  };
}

export function registerProfileSubcommands(gateway: Command): void {
  gateway
    .command('add')
    .description('Add a named gateway profile')
    .argument('<name>', 'profile name (lowercase kebab-case)')
    // Positional URL: the global --url target flag is parsed at program level,
    // so a same-named subcommand option can never receive a value.
    .argument('<ws-url>', 'gateway WebSocket URL, e.g. wss://host:7777')
    .option('--use', 'make this the active profile')
    .action((name: string, url: string, opts: { use?: boolean }, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      try {
        assertProfileName(name);
        assertGatewayUrl(url);
        const profiles = loadProfiles();
        if (profiles.gateways[name]) {
          output.error(`profile '${name}' already exists — remove it first or pick another name`);
          process.exit(1);
        }
        profiles.gateways[name] = { url };
        if (opts.use || !profiles.active) profiles.active = name;
        saveProfiles(profiles);
        const entry = redactProfile(name, profiles.gateways[name], profiles.active);
        if (output.json) output.writeJson(entry);
        else {
          output.write(
            `${green('added')} ${name} ${dim(url)}${entry.active ? ` ${dim('(active)')}` : ''}\n` +
              `${dim(`next: farmslot login ${name}`)}\n`,
          );
        }
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  gateway
    .command('remove')
    .description('Remove a gateway profile')
    .argument('<name>', 'profile name')
    .action((name: string, _opts: unknown, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const profiles = loadProfilesOrExit(output);
      if (!profiles.gateways[name]) {
        output.error(`profile '${name}' not found`);
        process.exit(1);
      }
      delete profiles.gateways[name];
      if (profiles.active === name) delete profiles.active;
      saveProfiles(profiles);
      if (output.json) output.writeJson({ removed: name });
      else output.write(`${green('removed')} ${name}\n`);
    });

  gateway
    .command('list')
    .description('List gateway profiles (secrets never shown)')
    .action((_opts: unknown, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const profiles = loadProfilesOrExit(output);
      const entries = Object.entries(profiles.gateways).map(([name, profile]) =>
        redactProfile(name, profile, profiles.active),
      );
      if (output.json) {
        output.writeJson({ active: profiles.active ?? null, gateways: entries });
        return;
      }
      if (entries.length === 0) {
        output.write(
          `${dim('no profiles — add one with: farmslot gateway add <name> <ws-url>')}\n`,
        );
        return;
      }
      for (const entry of entries) {
        const marker = entry.active ? green('* ') : '  ';
        const auth = entry.loggedIn ? green(`${entry.authMode} (logged in)`) : dim('no credential');
        output.write(`${marker}${bold(entry.name)}  ${entry.url}  ${auth}\n`);
      }
    });

  gateway
    .command('use')
    .description('Set the active gateway profile')
    .argument('<name>', 'profile name')
    .action((name: string, _opts: unknown, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const profiles = loadProfilesOrExit(output);
      if (!profiles.gateways[name]) {
        output.error(
          `profile '${name}' not found — add it with: farmslot gateway add ${name} <ws-url>`,
        );
        process.exit(1);
      }
      profiles.active = name;
      saveProfiles(profiles);
      if (output.json) output.writeJson({ active: name });
      else
        output.write(`${green('active profile:')} ${name} ${dim(profiles.gateways[name].url)}\n`);
    });
}
