// commands/certs.ts: provision TLS certs so the gateway can serve wss://. A hosted
// HTTPS Command Center (https://farmslot.io/cc) cannot open a ws:// socket to a local
// gateway (Chrome blocks it as mixed content), but wss:// is not blocked. Two slots:
//   - Tailscale (when signed in): `tailscale cert` mints a publicly trusted cert for
//     this machine's MagicDNS name, valid in stock browsers and the Companion app.
//   - Local (when mkcert is installed): localhost + LAN/VPN IPs (+ --name/--ip extras),
//     trusted through mkcert's local CA.
// The gateway serves both on one TLS port by SNI. `farmslot up` picks them up.
import { spawnSync, type StdioOptions } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';

import type { Command } from 'commander';

import { bold, cyan, dim, green, yellow } from '../colors.js';
import {
  defaultGatewayCertPath,
  defaultGatewayKeyPath,
  gatewayCertsDir,
  tailscaleGatewayCertPath,
  tailscaleGatewayKeyPath,
} from '../gateway-tls.js';
import { runTailscale, tailscaleDnsName } from '../host-network.js';
import { OutputContext } from '../output.js';

export interface CertsSetupOptions {
  name: string[];
  ip: string[];
  tailscale: boolean;
}

interface IssuedCert {
  kind: 'tailscale' | 'local';
  certPath: string;
  keyPath: string;
  sans: string[];
}

function mkcertAvailable(): boolean {
  return spawnSync('mkcert', ['-version'], { stdio: 'ignore' }).status === 0;
}

/** localhost + loopback + this machine's hostname/IPv4s (LAN and VPN) + extra SANs. Only
 * IPv4 is enrolled: the gateway advertises IPv4 wss:// candidates (see hosted-connect.ts /
 * pairing.ts), and ::1 already covers IPv6 loopback. */
function localCertSans(extraNames: readonly string[], extraIps: readonly string[]): string[] {
  const sans = new Set<string>(['localhost', '127.0.0.1', '::1']);
  const host = hostname().replace(/\.local$/, '');
  if (host) sans.add(host);
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family === 'IPv4' && !iface.internal) sans.add(iface.address);
    }
  }
  for (const extra of [...extraNames, ...extraIps]) sans.add(extra);
  return [...sans];
}

/** Child tool output: the terminal normally; stderr under --json so stdout stays one JSON document. */
function childStdio(output: OutputContext): StdioOptions {
  return output.json ? ['ignore', process.stderr.fd, 'inherit'] : 'inherit';
}

function fail(output: OutputContext, message: string): never {
  output.error(message);
  process.exit(1);
}

function issueTailscaleCert(output: OutputContext, dnsName: string): IssuedCert | null {
  const certPath = tailscaleGatewayCertPath();
  const keyPath = tailscaleGatewayKeyPath();
  const result = runTailscale(['cert', '--cert-file', certPath, '--key-file', keyPath, dnsName], {
    timeout: 120_000,
    stdio: childStdio(output),
  });
  if (result?.status === 0 && existsSync(certPath) && existsSync(keyPath)) {
    return { kind: 'tailscale', certPath, keyPath, sans: [dnsName] };
  }
  output.notice(
    `${yellow('  tailscale cert failed')} ${dim(
      `for ${dnsName}. Next: enable HTTPS certificates in the Tailscale admin console (DNS page), ` +
        `then re-run \`farmslot certs setup\`; run \`tailscale cert ${dnsName}\` to see the error.`,
    )}\n`,
  );
  return null;
}

function issueLocalCert(output: OutputContext, sans: string[]): IssuedCert {
  // Install the mkcert local CA into the system/browser trust stores (idempotent).
  const install = spawnSync('mkcert', ['-install'], { stdio: childStdio(output) });
  if (install.status !== 0) {
    fail(
      output,
      'mkcert -install failed to register the local CA. ' +
        'Next: run `mkcert -install` manually to see the error, then re-run `farmslot certs setup`.',
    );
  }
  const certPath = defaultGatewayCertPath();
  const keyPath = defaultGatewayKeyPath();
  const issue = spawnSync('mkcert', ['-cert-file', certPath, '-key-file', keyPath, ...sans], {
    stdio: childStdio(output),
  });
  if (issue.status !== 0 || !existsSync(certPath) || !existsSync(keyPath)) {
    fail(
      output,
      `mkcert failed to issue the cert (expected ${certPath}). ` +
        'Next: re-run `farmslot certs setup`; if it persists, run the printed mkcert command manually.',
    );
  }
  return { kind: 'local', certPath, keyPath, sans };
}

export function setupCerts(output: OutputContext, opts: CertsSetupOptions): void {
  mkdirSync(gatewayCertsDir(), { recursive: true, mode: 0o700 });
  const dnsName = opts.tailscale ? tailscaleDnsName() : null;
  const issued: IssuedCert[] = [];
  const tailscaleCert = dnsName ? issueTailscaleCert(output, dnsName) : null;
  if (tailscaleCert) issued.push(tailscaleCert);

  if (mkcertAvailable()) {
    issued.push(issueLocalCert(output, localCertSans(opts.name, opts.ip)));
  } else if (!tailscaleCert) {
    fail(
      output,
      'No cert source available: Tailscale is not signed in (or its cert failed) and mkcert is not installed. ' +
        'Next: sign in to Tailscale with HTTPS certificates enabled, or install mkcert ' +
        '(macOS: `brew install mkcert`; see https://github.com/FiloSottile/mkcert#installation), ' +
        'then re-run `farmslot certs setup`.',
    );
  } else {
    output.notice(
      `${yellow('  local/LAN cert skipped')} ${dim(
        `(mkcert is not installed, so localhost and LAN wss:// are unavailable${
          opts.name.length > 0 || opts.ip.length > 0 ? '; --name/--ip ignored' : ''
        }; the Tailscale cert covers only its MagicDNS name). ` +
          'Next: `brew install mkcert`, then re-run `farmslot certs setup`.',
      )}\n`,
    );
  }

  if (output.json) {
    // Top-level certPath/keyPath/sans keep the pre-Tailscale shape (the local cert).
    const local = issued.find((cert) => cert.kind === 'local');
    output.writeJson({
      ...(local ? { certPath: local.certPath, keyPath: local.keyPath, sans: local.sans } : {}),
      certs: issued,
    });
    return;
  }
  output.write(`${green('gateway TLS certs ready')}\n`);
  for (const cert of issued) {
    output.write(`  ${bold(cert.kind)}\n`);
    output.write(`    ${dim('cert')}   ${cyan(cert.certPath)}\n`);
    output.write(`    ${dim('key')}    ${cyan(cert.keyPath)}\n`);
    output.write(`    ${dim('names')}  ${dim(cert.sans.join(', '))}\n`);
  }
  output.write(
    `  ${dim('next')}   ${bold('farmslot up')} ${dim('(serves wss:// on --port + 1, both certs by SNI)')}\n`,
  );
  if (issued.some((cert) => cert.kind === 'local')) {
    output.write(
      `${yellow('  Note:')} ${dim('the local cert covers current LAN/VPN addresses; re-run after your IP changes.')}\n`,
    );
  }
}

export function registerCertsCommand(program: Command): void {
  const certs = program
    .command('certs')
    .description('Manage the gateway TLS certs used for wss:// (hosted Command Center support)');

  const collect = (value: string, previous: string[]): string[] => [...previous, value];
  certs
    .command('setup')
    .description(
      'Provision TLS certs (Tailscale cert when signed in, mkcert for localhost/LAN) so the gateway can serve wss://',
    )
    .option('--name <host>', 'extra DNS name for the local cert (repeatable)', collect, [])
    .option('--ip <addr>', 'extra IP address for the local cert (repeatable)', collect, [])
    .option('--no-tailscale', 'skip `tailscale cert` even when Tailscale is signed in')
    .action((opts: CertsSetupOptions, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      setupCerts(output, opts);
    });
}
