import { createInterface } from 'node:readline/promises';

import type { Command } from 'commander';

import {
  hasAuthErrorCode,
  passwordProtectedUrl,
  passwordTransportMessage,
  personSessionCaption,
} from '@farmslot/protocol';

import { dim, green, red, yellow } from '../colors.js';
import { isMachineMode } from '../envelope.js';
import {
  describeProbe,
  exchangePairingCode,
  exchangePerson,
  type GatewayAuthProbe,
  personSessionClient,
  probeGatewayAuth,
  type StagedPersonExchange,
  verifyAndSavePersonExchange,
} from '../gateway-auth.js';
import { deviceKeysPath, removeDeviceKey } from '../gateway-device-key.js';
import {
  type GatewayProfilesFile,
  loadProfiles,
  loadProfilesOrExit,
  otherHostProfilesNote,
  profileForUrl,
  profilesPath,
  resolveEnvGatewayUrl,
  saveProfiles,
  storedProfileCredential,
} from '../gateway-profiles.js';
import { signInWithGitHub } from '../github-login.js';
import { openUrl } from '../open-url.js';
import { OutputContext } from '../output.js';
import { withProgress } from '../progress.js';
import { assertSessionFarmHome } from '../session-farm-home.js';

import { registerAuthPasswordCommand } from './auth-password.js';
import { readExistingPassword, readTokenArgument } from './password-prompt.js';

function requireProfile(
  profiles: GatewayProfilesFile,
  name: string | undefined,
  output: OutputContext,
): { name: string } {
  // The active profile of a home that is not this session's can be somebody else's sign-in.
  if (!name) assertSessionFarmHome();
  const resolved = name ?? profiles.active;
  if (!resolved) {
    output.error(
      'no profile given and no active profile — add one with: farmslot gateway add <name> <ws-url>',
    );
    process.exit(1);
  }
  if (!profiles.gateways[resolved]) {
    output.error(`profile '${resolved}' not found (see: farmslot gateway list)`);
    process.exit(1);
  }
  return { name: resolved };
}

interface LoginOptions {
  code?: string;
  token?: string;
  password?: boolean;
  passwordStdin?: boolean;
  principal?: string;
  github?: boolean;
  browser?: boolean;
}

/**
 * Resolves the target profile for `farmslot login` from positional `[profile]`, global
 * `--gateway` / `--url` flags, and `GW_URL` (ahead of the active profile, matching CLI routing
 * precedence) BEFORE prompting for or reading any credential. Uses the exact same URL matcher
 * as `resolveGatewayTarget` so login and subsequent requests always target the same profile.
 */
export function resolveLoginProfileName(
  profileArg: string | undefined,
  globals: { gateway?: string; url?: string },
  profiles?: GatewayProfilesFile,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (globals.url) {
    throw new Error(
      '`farmslot login` saves credentials to a named profile and does not accept --url. Add a profile first with `farmslot gateway add <name> <ws-url>`, then run `farmslot login <name>`.',
    );
  }
  if (globals.gateway && profileArg && globals.gateway !== profileArg) {
    throw new Error(
      `Conflicting profile targets: positional '${profileArg}' and --gateway '${globals.gateway}'. Pass only one.`,
    );
  }
  const explicit = profileArg ?? globals.gateway;
  if (explicit) return explicit;
  const envUrl = resolveEnvGatewayUrl(env);
  if (envUrl && profiles) {
    const matched = profileForUrl(envUrl.url, profiles, { exactOnly: true });
    if (!matched) {
      throw new Error(
        `No stored gateway profile matches ${envUrl.name} (${envUrl.url}). Add one with \`farmslot gateway add <name> <ws-url>\`, or pass a profile name explicitly.${otherHostProfilesNote(envUrl.url, profiles)}`,
      );
    }
    assertSessionFarmHome(env);
    return matched.name;
  }
  return undefined;
}

/** Exchanges the one credential these options name, without saving anything yet. */
async function presentCredential(
  opts: LoginOptions,
  name: string,
  profile: GatewayProfilesFile['gateways'][string],
  output: OutputContext,
) {
  let stagedPerson: StagedPersonExchange | undefined;
  let stagedSecret: { authMode: 'token' | 'password'; secret: string } | undefined;
  if (opts.code) {
    try {
      const exchanged = await withProgress(
        `Exchanging pairing code for ${name}`,
        () => exchangePairingCode(profile.url, opts.code as string),
        !isMachineMode(output),
      );
      stagedSecret = { authMode: exchanged.authMode, secret: exchanged.secret };
    } catch (error) {
      if (!hasAuthErrorCode(error, 'AUTH_PERSON_SESSION_REQUIRED')) throw error;
      stagedPerson = await exchangePerson(profile, { code: opts.code }, { bind: true });
    }
  } else if (opts.token) {
    stagedSecret = { authMode: 'token', secret: opts.token };
  } else if (opts.password || opts.passwordStdin) {
    if (!passwordProtectedUrl(profile.url)) {
      throw new Error(passwordTransportMessage());
    }
    const password = await readExistingPassword({
      passwordStdin: opts.passwordStdin,
      json: output.json,
    });
    const principalId = opts.principal?.trim();
    stagedPerson = await withProgress(
      `Signing in to ${name}`,
      () =>
        exchangePerson(
          profile,
          { password, ...(principalId ? { principalId } : {}) },
          { bind: true },
        ),
      !isMachineMode(output),
    );
  } else if (opts.github)
    stagedPerson = await signInWithGitHub(profile.url, (url) => {
      process.stderr.write(`Sign in with GitHub in your browser:\n  ${url}\n`);
      if (opts.browser !== false) openUrl(url);
    });
  return { stagedPerson, stagedSecret };
}

export function registerAuthCommands(program: Command): void {
  program
    .command('login')
    .description('Authenticate a gateway profile (GitHub, pairing code, token, or password)')
    .argument('[profile]', 'profile name; defaults to the active profile')
    .option('--github', 'sign in with GitHub in your browser, where the gateway offers it')
    .option('--no-browser', 'print the GitHub address instead of opening it')
    .option('--code <pairing-code>', 'pairing code from Command Center / pairing.create')
    .option('--token <token>', 'gateway token, or - to read it from stdin', readTokenArgument)
    .option(
      '--password',
      'prompt interactively for a person password (exchanged for a device session)',
    )
    .option('--password-stdin', 'read the person password from stdin instead of a terminal prompt')
    .option('--principal <principal-id>', 'username for password sign-in on multi-user gateways')
    .action(async (profileArg: string | undefined, opts: LoginOptions, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as {
        json?: boolean;
        gateway?: string;
        url?: string;
      };
      const output = new OutputContext(globals.json ?? false);
      try {
        if (opts.password && opts.passwordStdin) {
          output.error('use either --password or --password-stdin, not both');
          process.exit(1);
        }
        const passwordRequested = Boolean(opts.password || opts.passwordStdin);
        const flagCount = [opts.code, opts.token, passwordRequested, opts.github].filter(
          Boolean,
        ).length;
        if (flagCount > 1) {
          output.error(
            'use exactly one of --github, --code, --token, or --password/--password-stdin',
          );
          process.exit(1);
        }
        if (opts.principal && !passwordRequested) {
          output.error('--principal can only be used with --password or --password-stdin');
          process.exit(1);
        }
        const profiles = loadProfiles();
        const targetProfile = resolveLoginProfileName(profileArg, globals, profiles);
        const { name } = requireProfile(profiles, targetProfile, output);
        const profile = profiles.gateways[name];

        let { stagedPerson, stagedSecret } = await presentCredential(opts, name, profile, output);
        // No credential flags: verify whatever is stored (or that none is needed).

        let probe: GatewayAuthProbe;
        let committedPerson = false;
        if (stagedPerson) {
          const pending = stagedPerson;
          probe = await withProgress(
            `Verifying ${name}`,
            () => verifyAndSavePersonExchange(profile, profiles, pending),
            !isMachineMode(output),
          );
          committedPerson = probe.state === 'authenticated';
        } else {
          probe = await withProgress(
            `Verifying ${name}`,
            () =>
              probeGatewayAuth(
                profile.url,
                stagedSecret
                  ? stagedSecret.authMode === 'password'
                    ? { password: stagedSecret.secret }
                    : { token: stagedSecret.secret }
                  : storedProfileCredential(name, profile),
              ),
            !isMachineMode(output),
          );
          if (probe.errorCode === 'AUTH_PERSON_SESSION_REQUIRED' && opts.token) {
            const pending = await exchangePerson(
              profile,
              { credential: opts.token },
              { bind: true },
            );
            stagedSecret = undefined;
            probe = await verifyAndSavePersonExchange(profile, profiles, pending);
            committedPerson = probe.state === 'authenticated';
          }
        }
        if (
          probe.state === 'authenticated' &&
          probe.principal?.subjectKind === 'person' &&
          !committedPerson &&
          (Boolean(stagedSecret) || !profile.personSession)
        ) {
          throw new Error(
            'Person access tokens are not saved. Sign in with a person credential or a pairing code.',
          );
        }
        if (probe.state === 'authenticated' || probe.state === 'no-auth') {
          // Persist ONLY what the gateway actually verified: a no-auth gateway
          // cannot validate a supplied secret, so storing one would keep an
          // unverified (possibly wrong) credential around.
          const verifiedCredential = probe.state === 'authenticated' && flagCount === 1;
          if (verifiedCredential && !committedPerson && stagedSecret) {
            profile.authMode = stagedSecret.authMode;
            profile.secret = stagedSecret.secret;
            delete profile.personSession;
            saveProfiles(profiles);
          }
          if (output.json) {
            output.writeJson({
              profile: name,
              state: probe.state,
              authMode: probe.authMode,
              principal: probe.principal ?? null,
              credentialStored: verifiedCredential,
              session: profile.personSession?.session ?? null,
            });
          } else {
            output.write(`${green('[OK]')} ${describeProbe(name, profile, probe)}\n`);
            if (profile.personSession)
              output.write(`${personSessionCaption(profile.personSession.session)}\n`);
            if (probe.state === 'no-auth' && flagCount === 1) {
              output.write(
                `${dim('gateway requires no auth — credential NOT stored (cannot be verified)')}\n`,
              );
            }
          }
          return;
        }
        // Failed verification must not persist a bad credential.
        output.error(describeProbe(name, profile, probe));
        if (probe.state === 'inactive' && flagCount === 0) {
          output.error(
            'provide a credential: farmslot login ' +
              name +
              ' --code <pairing-code> | --token <t> | --password | --password-stdin',
          );
        }
        process.exit(1);
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  program
    .command('logout')
    .description('Sign out this device or forget a service-profile credential')
    .argument('[profile]', 'profile name; defaults to the active profile')
    .option('--yes', 'confirm revoking this device sign-in')
    .action(async (profileArg: string | undefined, opts: { yes?: boolean }, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const profiles = loadProfilesOrExit(output);
      const { name } = requireProfile(profiles, profileArg, output);
      const profile = profiles.gateways[name];
      const hadSecret = Boolean(profile.secret || profile.personSession);
      const sessionId = profile.personSession?.session.id;
      let revoked: boolean | undefined;
      if (profile.personSession) {
        if (!opts.yes) {
          if (!process.stdin.isTTY || output.json)
            throw new Error('Use --yes to confirm revoking this device sign-in.');
          const prompt = createInterface({ input: process.stdin, output: process.stdout });
          let answer: string;
          try {
            answer = await prompt.question('Revoke this device sign-in? [y/N] ');
          } finally {
            prompt.close();
          }
          if (!['y', 'yes'].includes(answer.trim().toLowerCase())) return;
        }
        const client = personSessionClient(profile, profiles);
        try {
          revoked = await client.signOut();
        } finally {
          await client.dispose();
        }
      }
      delete profile.secret;
      delete profile.authMode;
      saveProfiles(profiles);
      removeDeviceKey(sessionId, deviceKeysPath(profilesPath()));
      if (output.json)
        output.writeJson({
          profile: name,
          loggedOut: hadSecret,
          ...(sessionId ? { revoked } : {}),
        });
      else {
        if (revoked === false)
          output.write(
            `${name}: the gateway did not confirm this sign-out. Revoke the device under Signed-in devices.\n`,
          );
        output.write(
          hadSecret
            ? `${green('[OK]')} ${name}: credential removed\n`
            : `${dim(`${name}: no stored credential`)}\n`,
        );
      }
    });

  const auth = program.command('auth').description('Gateway authentication');
  registerAuthPasswordCommand(auth);
  auth
    .command('status')
    .description('Show auth state for one or all gateway profiles')
    .argument('[profile]', 'profile name; defaults to the active profile')
    .option('--all', 'probe every configured profile')
    .action(async (profileArg: string | undefined, opts: { all?: boolean }, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const profiles = loadProfilesOrExit(output);
      let names: string[];
      if (opts.all) {
        names = Object.keys(profiles.gateways);
        if (names.length === 0) {
          output.error('no gateway profiles configured');
          process.exit(1);
        }
      } else {
        names = [requireProfile(profiles, profileArg, output).name];
      }

      const results = await withProgress(
        names.length === 1 ? `Checking ${names[0]}` : `Checking ${names.length} profiles`,
        () =>
          Promise.all(
            names.map(async (name) => {
              const profile = profiles.gateways[name];
              const probe = await probeGatewayAuth(
                profile.url,
                storedProfileCredential(name, profile),
              );
              return { name, profile, probe };
            }),
          ),
        !isMachineMode(output),
      );

      const ok = results.every(
        (r) => r.probe.state === 'authenticated' || r.probe.state === 'no-auth',
      );
      if (output.json) {
        output.writeJson({
          ok,
          profiles: results.map((r) => ({
            profile: r.name,
            url: r.profile.url,
            state: r.probe.state,
            authMode: r.probe.authMode ?? null,
            principal: r.probe.principal ?? null,
            detail: r.probe.detail,
            session: r.profile.personSession?.session ?? null,
          })),
        });
      } else {
        for (const r of results) {
          const mark =
            r.probe.state === 'authenticated' || r.probe.state === 'no-auth'
              ? green('[OK]')
              : r.probe.state === 'inactive'
                ? yellow('[WARN]')
                : red('[FAIL]');
          output.write(`${mark} ${describeProbe(r.name, r.profile, r.probe)}\n`);
          if (r.profile.personSession)
            output.write(`${personSessionCaption(r.profile.personSession.session)}\n`);
        }
      }
      if (!ok) process.exit(1);
    });
}
