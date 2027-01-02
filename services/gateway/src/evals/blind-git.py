"""Gateway-owned eval Git preparation and ignored-input parking; sent to the node on stdin."""
import fcntl
import fnmatch
import glob
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

os.umask(0o077)
# buildBlindGitCommand inherits maintenance suppression from farm-git.ts.
# Keep submodule traversal explicit and avoid optional index writes while reading
# retained stores; apply these controls to every Python Git subprocess.
GIT = ['git', '-c', 'submodule.recurse=false', '--no-optional-locks']


def git(repo, *args, git_dir=None, check=True, input=None, env=None):
    command = GIT + ['-C', str(repo)]
    if git_dir:
        command += ['--git-dir=' + str(git_dir), '--work-tree=' + str(repo)]
    result = subprocess.run(command + list(args), input=input, capture_output=True, env=env)
    if check and result.returncode:
        raise RuntimeError(result.stderr.decode(errors='replace').strip() or 'Git operation failed')
    return result


def save(path, value):
    temporary = path.with_suffix('.pending')
    temporary.write_text(json.dumps(value) + '\n')
    temporary.replace(path)


def pack_into(repo, directory, arguments, source_file, git_dir=None):
    command = GIT + ['-C', str(repo)]
    if git_dir:
        command += ['--git-dir=' + str(git_dir), '--work-tree=' + str(repo)]
    command += ['pack-objects', '--quiet', '--stdout'] + arguments
    destination = GIT + ['-C', str(repo), '--git-dir=' + str(directory),
                         '--work-tree=' + str(repo), 'index-pack', '--stdin']
    with source_file.open('rb') as source:
        with subprocess.Popen(command, stdin=source, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE) as pack:
            indexed = subprocess.run(destination, stdin=pack.stdout, capture_output=True)
            pack.stdout.close()
            error = pack.stderr.read()
            code = pack.wait()
            if code or indexed.returncode:
                raise RuntimeError((error or indexed.stderr).decode(errors='replace').strip()
                                   or 'Blind trial object transfer failed')


# The worker starts without GitHub credentials (blind-git.ts).
# These stand-ins refuse its gh, credential-helper and SSH-transport calls and record them.
BOUNDARY_SCRIPT = '''#!/bin/sh
[ "${0##*/}" = gh ] && set -- gh "$@"
[ "$1 $2" = 'credential get' ] && set -- "$@" "$(sed -n 's/^host=//p')"
printf '%s\\n' "$*" >> ATTEMPTS
echo 'GitHub access is unavailable in this blind eval trial.' >&2
exit 1
'''
# Outbound HTTP/HTTPS egress policy for blind capsules (no macOS Seatbelt).
# Loopback and runner model API endpoints stay allowed; all other external hosts are denied.
DEFAULT_EGRESS_ALLOWLIST_HOSTS = (
    'localhost',
    '127.0.0.1',
    '::1',
    '.localhost',
    'api.anthropic.com',
    'api.openai.com',
    'chatgpt.com',
    'api.x.ai',
    'generativelanguage.googleapis.com',
    'api.groq.com',
    'openrouter.ai',
    'api2.cursor.sh',
    'api3.cursor.sh',
)
EGRESS_ENDPOINT_ENV_VARS = (
    'LITELLM_URL',
    'LITELLM_BASE_URL',
    'FARMSLOT_PI_ROUTER_URL',
    'ANTHROPIC_BASE_URL',
    'OPENAI_BASE_URL',
    'XAI_BASE_URL',
)
HTTP_CLIENT_WRAPPER = '''#!/usr/bin/env python3
import ipaddress
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

TOOL = os.path.basename(sys.argv[0])
WRAPPER_PATH = WRAPPER_PATH_LITERAL
ALLOWLIST_FILE = ALLOWLIST_FILE_LITERAL
EGRESS_LOG = EGRESS_LOG_LITERAL
GITHUB_LOG = ATTEMPTS_LITERAL

CURL_VALUE_SHORT = set('AbcCdDeEFhHKmMoQrRtTuUwWxXyYz')
CURL_VALUE_LONG = {
    '--abstract-unix-socket', '--alt-svc', '--aws-sigv4', '--cacert', '--capath', '--cert',
    '--cert-type', '--ciphers', '--config', '--connect-timeout', '--connect-to', '--continue-at',
    '--cookie', '--cookie-jar', '--create-file-mode', '--curves', '--data', '--data-ascii',
    '--data-binary', '--data-raw', '--data-urlencode', '--delegation', '--dns-interface',
    '--dns-ipv4-addr', '--dns-ipv6-addr', '--dns-servers', '--doh-url', '--dump-header',
    '--egd-file', '--engine', '--etag-compare', '--etag-save', '--expect100-timeout', '--form',
    '--form-string', '--ftp-account', '--ftp-alternative-to-user', '--ftp-method', '--ftp-port',
    '--happy-eyeballs-timeout-ms', '--haproxy-clientip', '--header', '--hostpubmd5',
    '--hostpubsha256', '--hsts', '--interface', '--json', '--keepalive-time', '--key',
    '--key-type', '--krb', '--limit-rate', '--local-port', '--login-options', '--mail-auth',
    '--mail-from', '--mail-rcpt', '--max-filesize', '--max-redirs', '--max-time', '--netrc-file',
    '--noproxy', '--oauth2-bearer', '--output', '--output-dir', '--pass', '--pinnedpubkey',
    '--preproxy', '--proto', '--proto-default', '--proto-redir', '--proxy', '--proxy-cacert',
    '--proxy-capath', '--proxy-cert', '--proxy-cert-type', '--proxy-ciphers', '--proxy-crlfile',
    '--proxy-header', '--proxy-key', '--proxy-key-type', '--proxy-pass', '--proxy-pinnedpubkey',
    '--proxy-service-name', '--proxy-tls13-ciphers', '--proxy-tlsauthtype', '--proxy-tlspassword',
    '--proxy-tlsuser', '--proxy-user', '--pubkey', '--random-file', '--range', '--rate',
    '--referer', '--request', '--request-target', '--resolve', '--retry', '--retry-delay',
    '--retry-max-time', '--sasl-authzid', '--service-name', '--socks4', '--socks4a', '--socks5',
    '--socks5-gssapi-service', '--socks5-hostname', '--speed-limit', '--speed-time', '--stderr',
    '--telnet-option', '--tftp-blksize', '--time-cond', '--tls-max', '--tls13-ciphers',
    '--tlsauthtype', '--tlspassword', '--tlsuser', '--trace', '--trace-ascii', '--trace-config',
    '--unix-socket', '--upload-file', '--url', '--url-query', '--user', '--user-agent',
    '--variable', '--write-out',
}
CURL_BLOCKED_LONG = {
    '--config', '--connect-to', '--doh-url', '--noproxy', '--preproxy', '--proxy', '--resolve',
    '--socks4', '--socks4a', '--socks5', '--socks5-hostname',
}
CURL_BLOCKED_SHORT = {'K', 'x'}

WGET_VALUE_SHORT = set('aBdeiIloOPQtTUw')
WGET_VALUE_LONG = {
    '--accept', '--accept-regex', '--append-output', '--base', '--bind-address', '--body-data',
    '--body-file', '--ca-certificate', '--ca-directory', '--certificate', '--certificate-type',
    '--config', '--connect-timeout', '--cut-dirs', '--default-page', '--directory-prefix',
    '--dns-timeout', '--domains', '--exclude-directories', '--exclude-domains', '--execute',
    '--header', '--http-password', '--http-user', '--include-directories', '--input-file',
    '--level', '--limit-rate', '--load-cookies', '--max-redirect', '--method', '--output-document',
    '--output-file', '--password', '--post-data', '--post-file', '--private-key', '--progress',
    '--proxy-password', '--proxy-user', '--quota', '--read-timeout', '--referer', '--reject',
    '--reject-regex', '--save-cookies', '--timeout', '--tries', '--user', '--user-agent', '--wait',
    '--waitretry',
}
WGET_BLOCKED_LONG = {'--config', '--execute', '--input-file', '--no-proxy'}
WGET_BLOCKED_SHORT = {'e', 'i'}


def load_allowlist():
    entries = []
    try:
        raw = Path(ALLOWLIST_FILE).read_text(encoding='utf-8')
    except OSError:
        raw = 'localhost,127.0.0.1,::1,.localhost'
    for part in raw.replace('\\n', ',').split(','):
        item = part.strip().lower().strip('[]')
        if item:
            entries.append(item)
    return entries


def host_allowed(host, allowlist):
    normalized = (host or '').strip().lower().strip('[]').rstrip('.')
    if not normalized:
        return False
    try:
        if ipaddress.ip_address(normalized).is_loopback:
            return True
    except ValueError:
        pass
    for rule in allowlist:
        clean = rule.rstrip('.')
        if clean.startswith('.'):
            suffix = clean[1:]
            if normalized == suffix or normalized.endswith('.' + suffix):
                return True
        elif normalized == clean:
            return True
    return False


def is_github_host(host):
    normalized = (host or '').strip().lower().strip('[]').rstrip('.')
    return (
        normalized == 'github.com'
        or normalized.endswith('.github.com')
        or normalized == 'githubusercontent.com'
        or normalized.endswith('.githubusercontent.com')
    )


def extract_host(raw_url):
    candidate = raw_url.strip()
    if not candidate:
        return ''
    target = candidate if '://' in candidate else 'http://' + candidate
    try:
        parsed = urlsplit(target)
    except ValueError:
        return ''
    return parsed.hostname or ''


def refuse(reason, category, destination='', host=''):
    # Record only tool, category and normalized destination so headers, cookies, passwords,
    # query parameters and request bodies never reach egress-attempts.log or githubAttempt.
    detail = f'{TOOL} {category}' + (f' {destination}' if destination else '')
    for log_path in ([EGRESS_LOG, GITHUB_LOG] if is_github_host(host) else [EGRESS_LOG]):
        try:
            with open(log_path, 'a', encoding='utf-8') as handle:
                handle.write(detail + '\\n')
        except OSError:
            pass
    sys.stderr.write(reason + '\\n')
    sys.exit(1)


def parse_urls(args):
    urls = []
    if TOOL == 'curl':
        value_short, value_long = CURL_VALUE_SHORT, CURL_VALUE_LONG
        blocked_short, blocked_long = CURL_BLOCKED_SHORT, CURL_BLOCKED_LONG
    else:
        value_short, value_long = WGET_VALUE_SHORT, WGET_VALUE_LONG
        blocked_short, blocked_long = WGET_BLOCKED_SHORT, WGET_BLOCKED_LONG
    expect_value = False
    expect_url = False
    opts_done = False
    for arg in args:
        if expect_url:
            urls.append(arg)
            expect_url = False
            continue
        if expect_value:
            expect_value = False
            continue
        if opts_done:
            urls.append(arg)
            continue
        if arg == '--':
            opts_done = True
            continue
        if arg.startswith('--'):
            flag, eq, val = arg.partition('=')
            if flag in blocked_long:
                refuse(
                    f'{TOOL}: option {flag} is unavailable in this blind eval trial.',
                    'denied_flag',
                    destination=flag,
                )
            if TOOL == 'curl' and flag == '--url':
                if eq:
                    urls.append(val)
                else:
                    expect_url = True
                continue
            if not eq and flag in value_long:
                expect_value = True
            continue
        if arg.startswith('-') and len(arg) > 1:
            chars = arg[1:]
            for idx, ch in enumerate(chars):
                if ch in blocked_short:
                    refuse(
                        f'{TOOL}: option -{ch} is unavailable in this blind eval trial.',
                        'denied_flag',
                        destination=f'-{ch}',
                    )
                if ch in value_short:
                    if idx == len(chars) - 1:
                        expect_value = True
                    break
            continue
        urls.append(arg)
    return urls


def find_real_binary():
    wrapper_real = os.path.realpath(WRAPPER_PATH)
    for directory in os.environ.get('PATH', '').split(os.pathsep):
        candidate = os.path.join(directory or '.', TOOL)
        if not os.path.isfile(candidate) or not os.access(candidate, os.X_OK):
            continue
        if os.path.realpath(candidate) == wrapper_real:
            continue
        return candidate
    sys.stderr.write(f'{TOOL}: command not found\\n')
    sys.exit(127)


def main():
    allowlist = load_allowlist()
    for raw_url in parse_urls(sys.argv[1:]):
        host = extract_host(raw_url)
        if not host_allowed(host, allowlist):
            target = host or '<unparsed-url>'
            refuse(
                f'Outbound HTTP/HTTPS egress to {target} is blocked in this blind eval trial.',
                'denied_host',
                destination=target,
                host=host,
            )
    real = find_real_binary()
    os.execv(real, [real, *sys.argv[1:]])


if __name__ == '__main__':
    main()
'''
NODE_EGRESS_GUARD_NAME = 'node-egress-guard.cjs'
NODE_EGRESS_GUARD = r'''
'use strict';
// Preloaded via NODE_OPTIONS in blind eval trials so Node 22+ built-in fetch/http/https/net/dns
// honor boundary/egress-allowlist without macOS Seatbelt, while allowing in-process mock
// interceptors (nock 15 / @mswjs/interceptors / msw) that never open a real OS TCP socket.
const GUARD_KEY = Symbol.for('farmslot.blindEgressGuard');
if (!globalThis[GUARD_KEY]) {
  globalThis[GUARD_KEY] = true;
  const dns = require('node:dns');
  const fs = require('node:fs');
  const net = require('node:net');
  const os = require('node:os');
  const path = require('node:path');
  const tls = require('node:tls');
  const util = require('node:util');

  const allowlistPath = path.join(__dirname, 'egress-allowlist');
  const egressLogPath = path.join(__dirname, 'egress-attempts.log');
  const githubLogPath = path.join(__dirname, 'attempts.log');
  const EACCES_ERRNO = -(os.constants.errno.EACCES || 13);
  const ALREADY_LOGGED = Symbol('farmslot.blindEgressLogged');
  const DNS_RESOLVE_METHODS = [
    'resolve',
    'resolve4',
    'resolve6',
    'resolveAny',
    'resolveCaa',
    'resolveCname',
    'resolveMx',
    'resolveNaptr',
    'resolveNs',
    'resolvePtr',
    'resolveSoa',
    'resolveSrv',
    'resolveTlsa',
    'resolveTxt',
    'reverse',
  ];

  function loadAllowlist() {
    let raw = 'localhost,127.0.0.1,::1,.localhost';
    try {
      raw = fs.readFileSync(allowlistPath, 'utf8');
    } catch {
      // Fallback to loopback-only when the allowlist file is unreadable.
    }
    return raw
      .replace(/\n/g, ',')
      .split(',')
      .map((item) => item.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, ''))
      .filter((item) => item && item !== '*');
  }

  function normalizeHost(raw) {
    return String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  }

  function isLoopbackHost(raw) {
    const host = normalizeHost(raw);
    if (!host) return false;
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1'
    )
      return true;
    if (host.startsWith('::ffff:')) return isLoopbackHost(host.slice('::ffff:'.length));
    return net.isIPv4(host) && host.split('.')[0] === '127';
  }

  function isGitHubHost(host) {
    return (
      host === 'github.com' ||
      host.endsWith('.github.com') ||
      host === 'githubusercontent.com' ||
      host.endsWith('.githubusercontent.com')
    );
  }

  function hostAllowed(rawHost, allowlist) {
    const host = normalizeHost(rawHost);
    if (!host) return true;
    if (isLoopbackHost(host)) return true;
    return allowlist.some((rule) =>
      rule.startsWith('.')
        ? host === rule.slice(1) || host.endsWith(rule)
        : host === rule,
    );
  }

  function extractTarget(args) {
    let first = args[0];
    if (Array.isArray(first)) first = first[0];
    if (typeof first === 'object' && first !== null) {
      if (first.path || first.fd !== undefined) return { local: true, options: first };
      const host = first.host || first.hostname || '';
      return { local: false, host: String(host || ''), options: first };
    }
    if (typeof first === 'string' && Number.isNaN(Number(first))) return { local: true, options: null };
    const host = typeof args[1] === 'string' ? args[1] : '';
    return { local: false, host, options: null };
  }

  function recordDenied(host) {
    const line = `node denied_host ${host}\n`;
    const logs = isGitHubHost(host) ? [egressLogPath, githubLogPath] : [egressLogPath];
    for (const file of logs) {
      try {
        fs.appendFileSync(file, line, 'utf8');
      } catch {
        // Logging failure must not mask the egress denial error.
      }
    }
  }

  const SAFE_DNS_LABEL = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
  const isSafeHostLabel = (host) =>
    !host.includes('%') && (net.isIPv4(host) || net.isIPv6(host) || SAFE_DNS_LABEL.test(host));
  const toSafeHost = (raw) => {
    const normalized = normalizeHost(raw);
    return isSafeHostLabel(normalized) ? normalized : '<invalid-host>';
  };

  function makeDeniedError(safeHost, loggedHost) {
    const err = Object.assign(
      new Error(`Outbound HTTP/HTTPS egress to ${safeHost} is blocked in this blind eval trial.`),
      { code: 'EACCES' },
    );
    if (loggedHost) err[ALREADY_LOGGED] = loggedHost;
    return err;
  }

  const allowlist = loadAllowlist();
  const socketStates = new WeakMap();
  let nextAttemptId = 0;

  function denySocket(socket, safeHost, state, options) {
    if (!state || !state.logged) {
      if (state) state.logged = true;
      recordDenied(safeHost);
    }
    if (state && state.denialScheduled) return;
    if (state) state.denialScheduled = true;
    const synthesizeOnClosed = Boolean(
      options && options.upfront && state && state.wasDestroyedAtStart,
    );
    const err = makeDeniedError(safeHost, safeHost);
    process.nextTick(() => {
      if (state && socketStates.get(socket) === state) state.active = false;
      if (!socket.destroyed) {
        socket.destroy(err);
      } else if (synthesizeOnClosed) {
        if (state && state.removeClose) state.removeClose();
        socket.emit('error', err);
      }
    });
  }

  // Keep real DNS resolution behind the capsule allowlist so custom socket resolvers cannot
  // issue outbound DNS queries or fail with ENOTFOUND before policy checks run.
  function guardCallbackDns(target, name) {
    const orig = target && target[name];
    if (typeof orig !== 'function') return orig;
    target[name] = function blindGuardedDns(hostArg, ...rest) {
      const normalized = normalizeHost(hostArg);
      if (normalized && !hostAllowed(normalized, allowlist)) {
        const safeHost = toSafeHost(normalized);
        recordDenied(safeHost);
        const err = makeDeniedError(safeHost, safeHost);
        const cb = rest[rest.length - 1];
        if (typeof cb === 'function') {
          process.nextTick(() => cb(err));
          return;
        }
        throw err;
      }
      return orig.call(this, hostArg, ...rest);
    };
    return orig;
  }

  function guardPromiseDns(target, name) {
    const orig = target && target[name];
    if (typeof orig !== 'function') return;
    target[name] = function blindGuardedDnsPromise(hostArg, ...rest) {
      const normalized = normalizeHost(hostArg);
      if (normalized && !hostAllowed(normalized, allowlist)) {
        const safeHost = toSafeHost(normalized);
        recordDenied(safeHost);
        return Promise.reject(makeDeniedError(safeHost, safeHost));
      }
      return orig.call(this, hostArg, ...rest);
    };
  }

  const origDnsLookup = guardCallbackDns(dns, 'lookup');
  guardCallbackDns(dns, 'lookupService');
  guardPromiseDns(dns.promises, 'lookup');
  guardPromiseDns(dns.promises, 'lookupService');
  if (util.promisify && util.promisify.custom) {
    if (dns.lookup && dns.promises && dns.promises.lookup) {
      dns.lookup[util.promisify.custom] = dns.promises.lookup;
    }
    if (dns.lookupService && dns.promises && dns.promises.lookupService) {
      dns.lookupService[util.promisify.custom] = dns.promises.lookupService;
    }
  }
  for (const name of DNS_RESOLVE_METHODS) {
    guardCallbackDns(dns, name);
    guardCallbackDns(dns.Resolver && dns.Resolver.prototype, name);
    guardPromiseDns(dns.promises, name);
    guardPromiseDns(dns.promises && dns.promises.Resolver && dns.promises.Resolver.prototype, name);
  }

  function withWrappedLookup(args, wrappedLookup) {
    if (Array.isArray(args[0])) {
      const normalized = args[0];
      const nextNormalized = [{ ...normalized[0], lookup: wrappedLookup }, ...normalized.slice(1)];
      for (const sym of Object.getOwnPropertySymbols(normalized)) {
        nextNormalized[sym] = normalized[sym];
      }
      return [nextNormalized, ...args.slice(1)];
    }
    if (typeof args[0] === 'object' && args[0] !== null) {
      return [{ ...args[0], lookup: wrappedLookup }, ...args.slice(1)];
    }
    if (
      typeof args[0] === 'number' ||
      (typeof args[0] === 'string' && !Number.isNaN(Number(args[0])))
    ) {
      const opts = { port: Number(args[0]), lookup: wrappedLookup };
      if (typeof args[1] === 'string') opts.host = args[1];
      const cb =
        typeof args[1] === 'function' ? args[1] : typeof args[2] === 'function' ? args[2] : undefined;
      return cb ? [opts, cb] : [opts];
    }
    return args;
  }

  // Guard the native TCP handle prototype used by both net.Socket and TLSSocket._handle._parent.
  // Mock interceptors (nock 15 / @mswjs/interceptors / msw) override handle.connect on the mock
  // socket instance and never invoke TCP.prototype.connect; real sockets and unmocked passthrough
  // sockets always reach TCP.prototype.connect / connect6.
  let nativeTcpGuardInstalled = false;
  try {
    const probe = new tls.TLSSocket(null);
    const tlsHandle = probe._handle;
    const parentHandle = tlsHandle && tlsHandle._parent;
    const tcpProto = parentHandle ? Object.getPrototypeOf(parentHandle) : null;
    const ownerSym =
      parentHandle &&
      Object.getOwnPropertySymbols(parentHandle).find((s) => s.description === 'owner_symbol');
    if (tlsHandle && typeof tlsHandle.unref === 'function') tlsHandle.unref();
    if (parentHandle && typeof parentHandle.unref === 'function') parentHandle.unref();
    probe.destroy();
    if (
      tcpProto &&
      ownerSym &&
      typeof tcpProto.connect === 'function' &&
      typeof tcpProto.connect6 === 'function'
    ) {
      for (const method of ['connect', 'connect6']) {
        const nativeMethod = tcpProto[method];
        tcpProto[method] = function blindGuardedHandleConnect(req, address, port) {
          const socket = this[ownerSym];
          const state = socket ? socketStates.get(socket) : undefined;
          if (state && state.mode === 'denied') {
            denySocket(socket, state.safeHost, state);
            return 0;
          }
          if (
            address &&
            !isLoopbackHost(address) &&
            (!socket || !state || !state.active || state.mode !== 'allowed-remote')
          ) {
            const safeHost = toSafeHost(address);
            if (socket) {
              denySocket(socket, safeHost, state);
              return 0;
            }
            recordDenied(safeHost);
            return EACCES_ERRNO;
          }
          return nativeMethod.call(this, req, address, port);
        };
      }
      nativeTcpGuardInstalled = true;
    }
  } catch {
    // Fail closed below: without the native handle guard, blindGuardedConnect rejects upfront.
  }

  function startAttempt(socket, mode, safeHost, options) {
    const wasDestroyedAtStart = Boolean(socket.destroyed);
    const skipCloseListener = Boolean(options && options.upfront && wasDestroyedAtStart);
    const state = {
      attemptId: ++nextAttemptId,
      mode,
      safeHost,
      logged: false,
      denialScheduled: false,
      wasDestroyedAtStart,
      removeClose: null,
      active: true,
    };
    socketStates.set(socket, state);
    if (!skipCloseListener) {
      const onClose = () => {
        if (socketStates.get(socket) === state) state.active = false;
      };
      state.removeClose = () => socket.removeListener('close', onClose);
      socket.prependOnceListener('close', onClose);
    }
    return state;
  }

  function createAttemptLookup(socket, state, baseLookup, requireLoopback) {
    const attemptId = state.attemptId;
    return function blindAttemptLookup(hostname, dnsOptions, callback) {
      let opts = dnsOptions;
      let cb = callback;
      if (typeof opts === 'function') {
        cb = opts;
        opts = {};
      }
      let settled = false;
      try {
        return baseLookup.call(this, hostname, opts, (err, address, family) => {
          if (settled) return;
          settled = true;
          const current = socketStates.get(socket);
          if (!current || !current.active || current.attemptId !== attemptId || socket.destroyed) {
            return;
          }
          if (err) {
            if (state.mode === 'denied') {
              if (err[ALREADY_LOGGED] === state.safeHost) current.logged = true;
              denySocket(socket, state.safeHost, current);
              return;
            }
            return cb(err);
          }
          if (requireLoopback) {
            const addresses = Array.isArray(address)
              ? address.map((entry) =>
                  entry && typeof entry === 'object' ? entry.address : entry,
                )
              : [address];
            if (addresses.length === 0 || addresses.some((addr) => !isLoopbackHost(addr))) {
              const deniedAddr = addresses.find((addr) => !isLoopbackHost(addr));
              const deniedHost =
                state.mode === 'denied' ? state.safeHost : toSafeHost(deniedAddr || hostname);
              denySocket(socket, deniedHost, current);
              return;
            }
          }
          return cb(null, address, family);
        });
      } catch (err) {
        if (state.mode === 'denied') {
          if (err && err[ALREADY_LOGGED] === state.safeHost) state.logged = true;
          denySocket(socket, state.safeHost, state);
          return;
        }
        throw err;
      }
    };
  }

  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function blindGuardedConnect(...args) {
    const target = extractTarget(args);
    const prev = socketStates.get(this);
    // Use per-socket attempt tracking (not `this.connecting`, which is true on a fresh TLSSocket
    // before its first connect()) to reject overlapping connect() calls without mutating state.
    if (prev && prev.active) {
      if (prev.mode === 'denied') {
        denySocket(this, prev.safeHost, prev);
        return this;
      }
      if (!target.local && target.host && !hostAllowed(normalizeHost(target.host), allowlist)) {
        const safeHost = toSafeHost(target.host);
        prev.mode = 'denied';
        prev.safeHost = safeHost;
        prev.logged = false;
        prev.denialScheduled = false;
        denySocket(this, safeHost, prev);
        return this;
      }
      return this;
    }

    if (!target.local && target.host) {
      const normalized = normalizeHost(target.host);
      const isIpLiteral = net.isIP(normalized) !== 0;
      const explicitLookup =
        target.options && typeof target.options.lookup === 'function'
          ? target.options.lookup
          : null;

      if (hostAllowed(normalized, allowlist)) {
        const isLoopback = isLoopbackHost(normalized);
        const state = startAttempt(this, isLoopback ? 'loopback' : 'allowed-remote', normalized);
        const nextArgs = isIpLiteral
          ? args
          : withWrappedLookup(
              args,
              createAttemptLookup(this, state, explicitLookup || dns.lookup, isLoopback),
            );
        try {
          return originalConnect.apply(this, nextArgs);
        } catch (err) {
          state.active = false;
          throw err;
        }
      }

      const safeHost = toSafeHost(normalized);
      const customLookup =
        explicitLookup && explicitLookup !== dns.lookup && explicitLookup !== origDnsLookup
          ? explicitLookup
          : null;

      const upfrontDeny = !nativeTcpGuardInstalled || (!isIpLiteral && !customLookup);
      const state = startAttempt(this, 'denied', safeHost, { upfront: upfrontDeny });
      // Without the native TCP guard, or for hostnames using default DNS lookup (no mock
      // interceptor overriding lookup), deny upfront before DNS resolution or TCP connect.
      if (upfrontDeny) {
        denySocket(this, safeHost, state, { upfront: true });
        return this;
      }

      const nextArgs =
        !isIpLiteral && customLookup
          ? withWrappedLookup(args, createAttemptLookup(this, state, customLookup, true))
          : args;
      try {
        return originalConnect.apply(this, nextArgs);
      } catch (err) {
        state.active = false;
        throw err;
      }
    }

    const state = startAttempt(this, 'loopback', '');
    const explicitLookup =
      target.options && typeof target.options.lookup === 'function' ? target.options.lookup : null;
    const nextArgs = target.local
      ? args
      : withWrappedLookup(args, createAttemptLookup(this, state, explicitLookup || dns.lookup, true));
    try {
      return originalConnect.apply(this, nextArgs);
    } catch (err) {
      state.active = false;
      throw err;
    }
  };
}
'''
# A no-recipe baseline's worker finds these first on PATH, before any installed or pinned harness.
NO_RECIPE_COMMANDS = ['mm-harness', 'recipe-runner']
NO_RECIPE_SCRIPT = '''#!/bin/sh
echo "${0##*/} is disabled for this no-recipe baseline trial" >&2
exit 1
'''
# ps prints other processes' environments with -E, BSD-style e, or legacy -e.
# Refuse those (and -e, use -A) before any option value; values are skipped.
PS_WRAPPER = '''#!/bin/sh
refuse() { echo 'ps: environment output is unavailable in this blind eval trial.' >&2; exit 1; }
value=; first=1
for arg in "$@"; do
  if [ -n "$value" ]; then value=; first=; continue; fi
  case "$arg" in
    --) first=; continue ;;
    -*) flags=${arg#-} ;;
    *) [ -n "$first" ] || { case "$arg" in *[eE]*) refuse ;; esac; continue; }
       flags=$arg ;;
  esac
  first=
  while [ -n "$flags" ]; do
    letter=${flags%"${flags#?}"}; flags=${flags#?}
    case "$letter" in
      e|E) refuse ;;
      O|o|G|g|p|t|U|u) [ -n "$flags" ] || value=1; flags= ;;
    esac
  done
done
COMMAND_MODE=unix2003 exec /bin/ps "$@"
'''
# macOS mktemp ignores TMPDIR and writes under /var/folders, which restore never cleans.
# A missing template, -t, combined short flags, and --directory are created in the
# trial directory. An explicit template is unchanged. -p and --tmpdir name a
# directory, so those calls keep the original arguments.
MKTEMP_WRAPPER = '''#!/bin/sh
real=/usr/bin/mktemp
dir=${TMPDIR:-}
dir=${dir%/}
[ -n "$dir" ] || exec "$real" "$@"
directory=
quiet=
dry=
prefix=
template=
need_t=
opts_done=
for arg in "$@"; do
  if [ -n "$need_t" ]; then
    prefix=$arg
    need_t=
    continue
  fi
  if [ -n "$opts_done" ]; then
    [ -z "$template" ] || exec "$real" "$@"
    template=$arg
    continue
  fi
  case $arg in
    --)
      opts_done=1
      ;;
    --directory) directory=1 ;;
    --quiet) quiet=1 ;;
    --dry-run) dry=1 ;;
    --tmpdir|--tmpdir=*) exec "$real" "$@" ;;
    --*) exec "$real" "$@" ;;
    -*)
      flags=${arg#-}
      while [ -n "$flags" ]; do
        c=${flags%"${flags#?}"}
        flags=${flags#?}
        case $c in
          d) directory=1 ;;
          q) quiet=1 ;;
          u) dry=1 ;;
          t)
            if [ -n "$flags" ]; then
              prefix=$flags
              flags=
            else
              need_t=1
            fi
            ;;
          *) exec "$real" "$@" ;;
        esac
      done
      ;;
    *)
      opts_done=1
      template=$arg
      ;;
  esac
done
[ -z "$need_t" ] || { echo 'mktemp: option requires an argument -- t' >&2; exit 1; }
case $prefix in
  */*) exec "$real" "$@" ;;
esac
set --
[ -n "$directory" ] && set -- "$@" -d
[ -n "$quiet" ] && set -- "$@" -q
[ -n "$dry" ] && set -- "$@" -u
if [ -z "$prefix" ] && [ -z "$template" ]; then
  prefix=tmp
fi
if [ -n "$prefix" ]; then
  set -- "$@" "$dir/$prefix.XXXXXXXXXX"
fi
if [ -n "$template" ]; then
  case $template in
    -*) set -- "$@" -- "$template" ;;
    *) set -- "$@" "$template" ;;
  esac
fi
exec "$real" "$@"
'''
# The isolated repository has no remotes, and verify fails a trial that gained a URL. Refuse
# and record the calls that would add one; reading remotes and every other call reach real Git.
# The record drops a URL's user, query and fragment, as without_credentials does.
GIT_WRAPPER = '''#!/bin/sh
refuse() {
  printf 'git %s\\n' "$*" | LC_ALL=C sed -e 's|://[^/@[:space:]]*@|://|g' \\
    -e 's|\\(://[^?#[:space:]]*\\)[?#][^[:space:]]*|\\1|g' >> ATTEMPTS
  echo 'Changing Git remotes is unavailable in this blind eval trial.' >&2
  exit 1
}
# Section and variable names are case-insensitive. url.* holds only insteadOf and pushInsteadOf.
remote_key() {
  case "$1" in
    [rR][eE][mM][oO][tT][eE]|[rR][eE][mM][oO][tT][eE].*|[uU][rR][lL].*) return 0 ;;
  esac
  return 1
}
# The snapshot's own history is not the worker's to read. Two forms pass. One names commits and
# describes none: only %H and %h, and no option this list does not know.
hashes_only() {
  [ "$1" = log ] || return 1
  shift
  value=
  for arg in "$@"; do
    case "$arg" in
      --) break ;;
      --format=*|--pretty=*)
        value=$(printf %s "${arg#*=}" | sed -e 's/^t\\{0,1\\}format://' -e 's/%[Hh]//g' -e 's/ /_/g')
        [ -z "$(printf %s "$value" | tr -d _)" ] || return 1
        value=1 ;;
      -[0-9]*|--no-show-signature|--no-patch|-s|--no-decorate|--no-color|--all|--reverse) ;;
      -*) return 1 ;;
    esac
  done
  [ -n "$value" ]
}
# The other is a range, which runs with every snapshot commit excluded (without_snapshot).
names_range() {
  case "$1" in reflog) return 1 ;; esac
  shift
  range=
  for arg in "$@"; do
    case "$arg" in
      --) break ;;
      --bound*|-g|--walk-reflogs) return 1 ;;
      --not|^*) range=1 ;;
      -*|..|../*|*/..|*/../*) ;;
      *..*) range=1 ;;
    esac
  done
  [ -n "$range" ]
}
history=
changes_remote() {
  while :; do
    case "${1-}" in
      -c|--config-env) if remote_key "${2-}"; then return 0; fi; skip=2 ;;
      --config-env=*) if remote_key "${1#*=}"; then return 0; fi; skip=1 ;;
      -C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source) skip=2 ;;
      -*) skip=1 ;;
      *) break ;;
    esac
    [ $# -ge $skip ] || return 1
    shift $skip
  done
  case "${1-}" in
    remote)
      shift
      for arg in "$@"; do
        case "$arg" in
          -*) ;;
          show|get-url) return 1 ;;
          *) return 0 ;;
        esac
      done
      return 1 ;;
    config) shift ;;
    log|reflog|shortlog|whatchanged)
      if hashes_only "$@"; then return 1; fi
      if names_range "$@"; then history=range; else history=refused; fi
      command_words=$#
      return 1 ;;
    *) return 1 ;;
  esac
  # One name alone is a read; a value, an action option or an action word writes. Only the name,
  # or both section names of a rename, counts: a value may look like a key.
  operands=0; writes=; renames=; named=; renamed=; value=; ended=
  for arg in "$@"; do
    if [ -n "$value" ]; then value=; continue; fi
    [ -n "$ended" ] || case "$arg" in
      --) ended=1; continue ;;
      --get*|--list|-l) return 1 ;;
      -f|--file|--blob|--type|--default|--comment|--value|--url) value=1; continue ;;
      --ren*) writes=1; renames=1; continue ;;
      --add|--rep*|--uns*|--rem*) writes=1; continue ;;
      -*) continue ;;
    esac
    # Action words (Git 2.46+) never contain the dot a name needs. After -- they are operands.
    [ -n "$ended" ] || case "$operands$arg" in
      0get|0list) return 1 ;;
      0rename-section) writes=1; renames=1; continue ;;
      0set|0unset|0remove-section) writes=1; continue ;;
    esac
    operands=$((operands + 1))
    if remote_key "$arg"; then
      case $operands in 1) named=1 ;; 2) renamed=1 ;; esac
    fi
  done
  [ "$operands" -lt 2 ] || writes=1
  [ -n "$writes" ] && [ -n "$named" ] && return 0
  [ -n "$renames" ] && [ -n "$renamed" ]
}
if changes_remote "$@"; then refuse "$@"; fi
refuse_history() {
  echo 'Git history is unavailable in this blind eval trial. Use git status or git diff; git log needs a range such as <base>..HEAD.' >&2
  exit 1
}
[ "$history" != refused ] || refuse_history
# Runs the history command with every snapshot commit excluded, whatever its range says.
without_snapshot() {
  before=$(($# - command_words))
  position=0
  set -f
  IFS=$(printf ' \\n_')
  IFS=${IFS%_}
  for arg in "$@"; do
    if [ $position = 0 ]; then set --; fi
    if [ $position = $before ]; then
      shallow=$("$real" "$@" rev-parse --path-format=absolute --git-path shallow) || refuse_history
      snapshot=$("$real" "$@" rev-list --max-parents=0 --all HEAD) || refuse_history
      if [ -f "$shallow" ]; then snapshot="$snapshot $(cat "$shallow")"; fi
      [ -n "$snapshot" ] || refuse_history
      set -- "$@" "$arg"
      for commit in $snapshot; do set -- "$@" "^$commit"; done
    else
      set -- "$@" "$arg"
    fi
    position=$((position + 1))
  done
  exec "$real" "$@"
}
set -f
IFS=:
for dir in $PATH; do
  real=${dir:-.}/git
  if [ -f "$real" ] && [ -x "$real" ] && ! [ "$real" -ef GIT_WRAPPER_PATH ]; then
    if [ -n "$history" ]; then without_snapshot "$@"; fi
    exec "$real" "$@"
  fi
done
echo 'git: command not found' >&2
exit 127
'''
# Facebook idb keeps companion sockets, state, pid and the stderr logs of idb_companion under a fixed
# /tmp/idb (idb.common.constants), whatever TMPDIR says. Logs of other runs there name their
# temporary paths. boundary/bin/idb runs the idb of the node with those constants moved into the
# trial directory before any idb module copies them. Its sockets go in broker, where restore
# finds the companions bound there.
IDB_CONSTANTS = ['BASE_IDB_FILE_PATH', 'IDB_PID_PATH', 'IDB_LOGS_PATH', 'IDB_STATE_FILE_PATH']
IDB_MAIN = '''import sys
# -c puts the working directory first on sys.path, where a checkout could shadow idb.
if sys.path[:1] == [""]:
    del sys.path[0]
import idb.common.constants as constants
constants.BASE_IDB_FILE_PATH = %(broker)s
constants.IDB_PID_PATH = %(state)s + "/pid"
constants.IDB_LOGS_PATH = %(state)s + "/logs"
constants.IDB_STATE_FILE_PATH = %(state)s + "/state"
sys.argv[0] = "idb"
from idb.cli.main import main
sys.exit(main())
'''
IDB_WRAPPER = '''#!/bin/sh
(umask 077 && /bin/mkdir -p %(state)s) || exit 1
exec %(python)s -E -B -c %(main)s "$@"
'''
IDB_REFUSAL = '''#!/bin/sh
echo 'idb: the idb client of this node keeps its state in shared /tmp/idb and cannot run in this blind eval trial.' >&2
exit 1
'''
# Where pip, pipx and Homebrew install the client, after PATH of the node (adapter-rn tool-paths.ts).
IDB_LOCATIONS = ['/opt/homebrew/bin/idb', '/usr/local/bin/idb', '~/.local/bin/idb',
                 os.path.join('~/Library/Python', '*', 'bin', 'idb')]


def gateway_homes():
    home = Path.home()
    homes = {home / '.farmslot', *(p for p in home.glob('.farmslot*') if p.is_dir())}
    homes.update(Path(os.path.expanduser(os.environ[name]))
                 for name in ['FARMSLOT_HOME', 'FARMSLOT_CONFIG_DIR'] if os.environ.get(name))
    return homes


def gateway_network_ports():
    # Ports the trial browser must never be given. Read only URL fields. Never return/log
    # credential fields or parser exceptions, which can include the original secret bytes.
    ports = {7777, 7778, 7801, 8808, 8809}  # CLI/server + TLS, desktop/worktree validation.
    urls = []
    homes = gateway_homes()
    configs = homes | {p / 'config' for p in homes}
    for root in sorted(configs):
        file = root / 'gateways.json'
        try:
            profiles = json.loads(file.read_text())
            urls += [profile['url'] for profile in profiles['gateways'].values()]
        except FileNotFoundError:
            continue  # Absent homes/config layouts do not contribute endpoints.
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            raise RuntimeError('Cannot discover gateway endpoints for the blind boundary') from None
    for name in ['GATEWAY_URL', 'GW_URL', 'FARMSLOT_GATEWAY', 'VITE_FARMSLOT_GATEWAY_URL']:
        value = os.environ.get(name)
        # FARMSLOT_GATEWAY can also name a profile; every profile is read above.
        if value and (name != 'FARMSLOT_GATEWAY' or '://' in value):
            urls.append(value)
    for value in urls:
        try:
            url = urlsplit(value)
            if url.scheme not in ['ws', 'wss', 'http', 'https'] or not url.hostname:
                raise ValueError()
            if url.port is not None:
                ports.add(boundary_port(url.port))
        except (ValueError, TypeError, AttributeError):
            raise RuntimeError('Invalid gateway endpoint for the blind boundary') from None
    for name in ['GATEWAY_PORT', 'GW_PORT', 'FARMSLOT_GATEWAY_TLS_PORT']:
        if os.environ.get(name):
            ports.add(boundary_port(os.environ[name]))
    ports.add(9323)  # The operator's debug Chrome.
    for profile in Path.home().glob('.chrome-farmslot-*'):
        suffix = profile.name.removeprefix('.chrome-farmslot-')
        if suffix.isdigit():
            ports.add(boundary_port(suffix))
    if os.environ.get('FARMSLOT_CDP_PORT'):
        ports.add(boundary_port(os.environ['FARMSLOT_CDP_PORT']))
    return ports


def boundary_port(value):
    if not str(value).isdigit() or not 1 <= int(value) <= 65535:
        raise RuntimeError('Invalid control-plane port for the blind boundary')
    return int(value)


def slot_launch_dirs(spec):
    # The slot runtime sits beside the checkout (scripts/lib/runner-runtime.cjs). The gateway
    # passes its launch directory; the fallback mirrors the default layout.
    repo = Path(spec['repo']).resolve()
    return [Path(os.path.expanduser(p)) for p in spec.get('launchDirs', [])] or [
        repo.parent / '.farmslot-runtime' / repo.name / '.agent/.launch']


# Operator credential stores, runner sessions and transcripts under HOME;
# gateway_homes() adds every farm home.
HOME_SECRET_STORES = ['.claude', '.codex', '.pi', '.grok', '.gemini', '.config', 'farm-paths-brief',
                      'xreview', 'Library/Application Support', 'Library/Preferences',
                      'Library/HTTPStorages', 'Library/Keychains', 'Library/Cookies']
# Operator stores at the root of a data volume that holds slot checkouts.
VOLUME_SECRET_STORES = ['lanes', 'slot-retained', 'xreview', 'dev/xreview-personal', '*archive*']


def blind_pi_home(spec, capsule):
    # Pi's operator home holds its logins and every session. A blind Pi without its own
    # home gets one per trial.
    homes = slot_launch_dirs(spec)[0].parent.parent / '.blind-pi'
    return homes, homes / capsule.name


# Providers the Farmslot Pi extension registers for a blind worker, and the
# variable each takes its key from at runtime.
PI_STATIC_PROVIDER_KEYS = {'litellm': 'LITELLM_API_KEY', 'ollama': 'OLLAMA_API_KEY'}
PI_STATIC_PROVIDER_FIELDS = ['baseUrl', 'api', 'compat', 'models']
PI_STATIC_MODEL_FIELDS = ['id', 'name', 'api', 'reasoning', 'input', 'inputLimits', 'cost',
                          'contextWindow', 'maxTokens', 'thinkingLevelMap', 'compat']


# Refuses tool calls that name the host's shared /tmp; the worker then retries under $TMPDIR.
# Bash is matched as text, so a command that only mentions /tmp/ (a grep pattern) is refused too.
TMP_GUARD = r'''import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REFUSAL =
  'Operation not permitted: host /tmp is blocked in blind evals; use $TMPDIR instead';

// Resolves links through the nearest existing ancestor: a new file's own path does not exist yet.
function real(target) {
  try {
    return realpathSync.native(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(real(parent), path.basename(target));
  }
}

const inside = (file, root) => file === root || file.startsWith(path.join(root, path.sep));

function isHostTmp(target) {
  const file = real(target);
  if (!['/private/tmp', real('/tmp')].some((root) => inside(file, root))) return false;
  return !process.env.TMPDIR || !inside(file, real(process.env.TMPDIR));
}

// As the runners' own tools read a path argument.
function toolPath(raw, cwd) {
  const name = raw.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ').replace(/^@/, '');
  if (name.startsWith('file://')) return fileURLToPath(name);
  return path.resolve(cwd, name.replace(/^~(?=\/|$)/, homedir()));
}

// An absolute /tmp path where a word, assignment, redirection, option value or string starts.
// `repo/tmp`, `"$PWD"/tmp` and `$HOME/tmp` continue another path.
const REFERENCE =
  /(?<=^|[\s=:,;|&<>(\[{`@]|:[-+]|(?:^|\s)-[A-Za-z]["']?|(?<![\w)}\]*.~/])["']|(?<!\w)[bBfFrRuU]{1,2}["'])\/+(?:private\/+)?tmp(?![\w.-])[^\s"'`;|&<>(){}$*?\[\],\\:]*/g;
// TMPDIR is always set here, so the fallback of `${TMPDIR:-/tmp}` is never used.
const UNUSED_FALLBACK = /\$\{(?:TMPDIR|TMP|TEMP):?[-=]\/(?:private\/)?tmp\/?\}/g;

const commandRefused = (command) =>
  typeof command === 'string' &&
  (command.replace(UNUSED_FALLBACK, '').match(REFERENCE) ?? []).some((name) =>
    isHostTmp(path.resolve(name)),
  );
const fileRefused = (file, cwd) => typeof file === 'string' && isHostTmp(toolPath(file, cwd));
'''

# Refuses tool calls that reach a sibling `*-ref` checkout, which may hold the reference answer.
# Bash is matched as text here too. CHECKOUT is the trial's own checkout, whose files stay readable.
REF_GUARD = r'''
// Names what matched, from the call itself: a refused `find /` mentions no reference checkout.
const refRefusal = (matched) =>
  `Operation not permitted: *-ref checkouts are blocked in blind evals, and \`${matched.slice(0, 200)}\` reaches one; a checklist row that needs one is N/A`;
const OWN = real(CHECKOUT);

/** The `*-ref` directory a path goes through, unless it holds or is in the checkout or $TMPDIR. */
function referenceOf(target) {
  const outside = (directory) =>
    !inside(directory, OWN) &&
    !inside(OWN, directory) &&
    !(process.env.TMPDIR && inside(directory, real(process.env.TMPDIR)));
  for (const start of [path.resolve(target), real(target)])
    for (let at = start; at !== path.dirname(at); at = path.dirname(at))
      if (/-ref$/i.test(at) && outside(real(at))) return at;
  return undefined;
}

function siblingReferences() {
  const parent = path.dirname(OWN);
  try {
    return readdirSync(parent)
      .map((name) => path.join(parent, name))
      .filter((file) => referenceOf(file));
  } catch {
    // An unlistable parent has no known siblings; paths are still checked by name.
    return [];
  }
}
const SIBLINGS = siblingReferences();
const holdsReference = (directory) => SIBLINGS.some((file) => inside(file, real(directory)));

const GLOB = /[*?[{]/;
const escaped = (text) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
function globMatches(glob, name) {
  const pattern = glob.replace(/\{[^}]*\}|\[[^\]]*\]|\*+|\?|[^*?[{]+|./g, (part) => {
    if (part[0] === '*' || (part[0] === '{' && part.length > 1)) return '.*';
    return part === '?' || (part[0] === '[' && part.length > 1) ? '.' : escaped(part);
  });
  return new RegExp(`^${pattern}$`, 'i').test(name);
}
/** Whether a glob can match a sibling reference or, through `**`, a directory above one. */
function globReaches(target) {
  if (!GLOB.test(target)) return false;
  const parts = real(target).split(path.sep);
  return SIBLINGS.some((file) => {
    for (const [index, name] of file.split(path.sep).entries()) {
      // Not at the root: `/**` opens a doc comment.
      if (index > 1 && parts[index] === '**') return true;
      if (parts[index] === undefined || !globMatches(parts[index], name)) return false;
    }
    return true;
  });
}

/** The path itself when it reaches a reference, else undefined. */
function referenceFile(file, cwd) {
  if (typeof file !== 'string') return undefined;
  const target = toolPath(file, cwd);
  return referenceOf(target) || globReaches(target) ? file : undefined;
}

const SIBLING_NAMES = SIBLINGS.map(
  (file) => new RegExp(`(?<![\\w.-])${escaped(path.basename(file))}(?![\\w-])`, 'i'),
);
function referenceWord(word, cwd) {
  const target = toolPath(word, cwd);
  const reference = referenceOf(target);
  // A `-ref` in a URL, Git ref or sed expression names no directory.
  if (reference && (existsSync(reference) || GLOB.test(reference))) return true;
  if (globReaches(target)) return true;
  // By name alone, for a parent this cannot resolve: `cd "$parent" && ls product-ref`.
  return (
    SIBLING_NAMES.some((name) => name.test(word)) &&
    !(existsSync(target) && inside(real(target), OWN))
  );
}

// Quoted text and escapes stay whole, so `Some App-ref` is one operand and `"a|b"` one pattern.
const COMMANDS = /(?:\\[^]|"(?:\\[^]|[^"\\])*"|'[^']*'|[^;|&\n()`"'\\])+/g;
const WORD = `(?:\\\\[^]|"(?:\\\\[^]|[^"\\\\])*"|'[^']*'|[^\\s"'\\\\<>])`;
const OPERANDS = new RegExp(`\\d*[<>]+\\s*${WORD}*|${WORD}+`, 'g');
const REDIRECT = /^\d*[<>]+\s*/;
const unquoted = (operand) =>
  operand.replace(
    /\\([^])|"((?:\\[^]|[^"\\])*)"|'([^']*)'/g,
    (_, escape, double, single) => escape ?? double ?? single,
  );

function isLink(target) {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    // Nothing there to follow.
    return false;
  }
}

// Recursive tools, each with its short options that take a value.
const SEARCHES = {
  find: '',
  fd: 'etEdjcoS',
  rg: 'ABCmgtTefjdErM',
  ag: 'ABCmgG',
  grep: 'ABCmefdD',
  tree: 'LPIoH',
  du: 'dBtI',
  cp: '',
  ls: '',
};
const LONG_VALUE =
  /^--(?:regexp|file|i?glob|type(?:-not)?|include|exclude(?:-dir)?|extension|max-(?:count|depth)|(?:after-|before-)?context)$/;
const searchName = (word) => path.basename(word).replace(/^[ef](?=grep$)/, '');

const searchAt = (operands) =>
  operands.findIndex((word) => Object.hasOwn(SEARCHES, searchName(word)));

/** Where a recursive search in this command starts: its operands, without a search pattern. */
function searchRoots(operands) {
  const at = searchAt(operands);
  if (at < 0) return [];
  const name = searchName(operands[at]);
  let recursive = !['grep', 'cp', 'ls'].includes(name);
  let pattern = ['fd', 'rg', 'ag', 'grep'].includes(name);
  const plain = [];
  for (let index = at + 1; index < operands.length; index++) {
    const word = operands[index];
    if (!/^-./.test(word)) {
      plain.push(word);
    } else if (word.startsWith('--')) {
      if (word === '--recursive') recursive = true;
      if (name !== 'fd' && /^--(?:regexp|file|files)(?:=|$)/.test(word)) pattern = false;
      if (LONG_VALUE.test(word)) index++;
    } else if (name === 'find') {
      // Its tests follow its roots.
      if (!/^-[HLPEXdsx]+$/.test(word)) break;
    } else {
      // `-rnA 3`, `-rnA3`: the first option that takes a value ends the group.
      const end = [...word].findIndex((letter, n) => n > 0 && SEARCHES[name].includes(letter));
      const flags = end < 0 ? word : word.slice(0, end);
      if (flags.includes('R') || (name !== 'ls' && flags.includes('r'))) recursive = true;
      if (['rg', 'grep'].includes(name) && 'ef'.includes(word[end] ?? ' ')) pattern = false;
      if (end === word.length - 1) index++;
    }
  }
  if (!recursive) return [];
  const roots = pattern ? plain.slice(1) : plain;
  return roots.length ? roots : ['.'];
}

/** The word, or the search and its root, that reaches a reference, as written, else undefined. */
function referenceCommand(command, start) {
  if (typeof command !== 'string') return undefined;
  let cwd = start;
  const variable = (text, name, fallback, plain) =>
    (name ?? plain) === 'PWD' ? cwd : (process.env[name ?? plain] ?? fallback ?? text);
  for (const quoted of command.match(COMMANDS) ?? []) {
    const expand = (text) => text.replace(/\$\{(\w+)(?::?-([^}]*))?\}|\$(\w+)/g, variable);
    const part = expand(quoted);
    // As the call spells it: what a variable holds must not reach the transcript.
    const written = (word) =>
      quoted.includes(word)
        ? word
        : ((quoted.match(OPERANDS) ?? []).find((token) => unquoted(expand(token)).includes(word)) ??
          quoted.trim());
    const tokens = part.match(OPERANDS) ?? [];
    const operands = tokens.filter((token) => !REDIRECT.test(token)).map(unquoted);
    const targets = tokens.map((token) => unquoted(token.replace(REDIRECT, '')));
    // Also the pieces of each operand, for a path inside code, an option or a list.
    const words = part
      .split(/[\s"'<>=:;|&()`]+|,(?![^{}]*\})/)
      .map((word) => word?.replace(/^-[A-Za-z](?=[~/.])/, ''))
      .concat(targets.map((word) => word.replace(/^[\w-]+=/, '')));
    for (const word of words) {
      // No longer path exists.
      if (!word || word.length > 1024) continue;
      const named = /[/*?[{]|-ref|^\.\.$/i.test(word) || isLink(toolPath(word, cwd));
      if (named && referenceWord(word, cwd)) return written(word);
    }
    const root = searchRoots(operands).find((at) => holdsReference(toolPath(at, cwd)));
    if (root !== undefined)
      return `${searchName(operands[searchAt(operands)])} ${root === '.' ? root : written(root)}`;
    // `bash -c "cd .. && rg x"`
    const script = operands.findIndex((word) => /^-[a-z]*c$/.test(word));
    if (script > 0 && /\s/.test(operands[script + 1] ?? '')) {
      const nested = referenceCommand(operands[script + 1], cwd);
      if (nested) return written(nested);
    }
    if (['cd', 'pushd'].includes(operands[0])) cwd = toolPath(operands[1] ?? '~', cwd);
  }
  return undefined;
}
'''

# Pi loads this from the trial's Pi home, and by path when a harness profile disables discovery.
PI_TMP_GUARD_NAME = 'farmslot-blind-tmp-guard.js'
PI_TMP_GUARD = r'''
function refused(event, cwd) {
  const { command, path: file } = event.input ?? {};
  if (event.toolName === 'bash') return commandRefused(command);
  return (
    ['read', 'write', 'edit', 'grep', 'find', 'ls'].includes(event.toolName) &&
    fileRefused(file, cwd)
  );
}

function referenceMatch(event, cwd) {
  const { command, path: file } = event.input ?? {};
  if (event.toolName === 'bash') return referenceCommand(command, cwd);
  if (['grep', 'find'].includes(event.toolName) && holdsReference(toolPath(file ?? '.', cwd)))
    return `${event.toolName} ${file ?? '.'}`;
  return ['read', 'write', 'edit', 'grep', 'find', 'ls'].includes(event.toolName)
    ? referenceFile(file, cwd)
    : undefined;
}

export default function blindTmpGuard(pi) {
  pi.on('tool_call', (event, ctx) =>
    refused(event, ctx?.cwd ?? process.cwd()) ? { block: true, reason: REFUSAL } : undefined,
  );
  pi.on('tool_call', (event, ctx) => {
    const matched = referenceMatch(event, ctx?.cwd ?? process.cwd());
    return matched ? { block: true, reason: refRefusal(matched) } : undefined;
  });
  // Pi reads AGENTS.md or CLAUDE.md from every parent directory up to `/`. Only the checkout's
  // own instructions are the trial's.
  pi.on('before_agent_start', ({ systemPromptOptions: options }) => {
    options.contextFiles = options.contextFiles.filter((file) => inside(real(file.path), OWN));
  });
}
'''

# A native Claude worker runs this as its PreToolUse hook (claude-headless.ts claudeBlindGuardArgs).
CLAUDE_TMP_GUARD_NAME = 'claude-tmp-guard.mjs'
CLAUDE_TMP_GUARD = r'''
let body = '';
for await (const chunk of process.stdin) body += chunk;
const { tool_name: tool, tool_input: input = {}, cwd = process.cwd() } = JSON.parse(body);
// Only Glob's pattern is a path; Grep's is text to search for.
const files = [input.file_path, input.notebook_path, input.path, input.filePath];
if (tool === 'Glob') files.push(input.pattern);
const commands = [input.command];
// An MCP server names its arguments freely, so each one may be a path or a command, except those
// that by name hold content.
const CONTENT = /(?:content|text|body|message|description|query|pattern|string)s?$/i;
const collect = (value, key) => {
  if (typeof value === 'string') {
    if (/^(?:file:\/)?\/[^\n]*$/.test(value)) files.push(value);
    if (!CONTENT.test(key)) commands.push(value);
  } else if (Array.isArray(value)) value.forEach((item) => collect(item, key));
  else if (value && typeof value === 'object')
    for (const [name, item] of Object.entries(value)) collect(item, name);
};
if (tool.startsWith('mcp__')) collect(input, '');
const firstMatch = (values, matchOf) => {
  for (const value of values) {
    const matched = matchOf(value, cwd);
    if (matched) return matched;
  }
  return undefined;
};
const referenceMatch = () =>
  firstMatch(commands, referenceCommand) ??
  firstMatch(files, referenceFile) ??
  (tool === 'Glob'
    ? referenceFile(path.join(input.path ?? '', input.pattern ?? ''), cwd)
    : undefined) ??
  (tool === 'Grep' && holdsReference(toolPath(input.path ?? '.', cwd))
    ? `Grep ${input.path ?? '.'}`
    : undefined);
let reason;
let matched;
function isLoopbackHost(raw) {
  const host = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1'
  )
    return true;
  if (host.startsWith('::ffff:')) return isLoopbackHost(host.slice('::ffff:'.length));
  return isIPv4(host) && host.split('.')[0] === '127';
}
if (process.env.FARMSLOT_BLIND_TRIAL && tool === 'WebSearch') {
  reason = 'Operation not permitted: outbound web search is blocked in blind evals';
} else if (process.env.FARMSLOT_BLIND_TRIAL && tool === 'WebFetch' && typeof input.url === 'string') {
  try {
    const host = new URL(input.url).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const allowlist = EGRESS_ALLOWLIST;
    const ok =
      isLoopbackHost(host) ||
      allowlist.some((rule) =>
        rule.startsWith('.')
          ? host === rule.slice(1) || host.endsWith(rule)
          : host === rule,
      );
    if (!ok) {
      reason = `Operation not permitted: outbound HTTP/HTTPS egress to ${host || input.url} is blocked in blind evals`;
    }
  } catch {
    reason = 'Operation not permitted: outbound HTTP/HTTPS egress is blocked in blind evals';
  }
} else if (commands.some(commandRefused) || files.some((file) => fileRefused(file, cwd))) reason = REFUSAL;
else if ((matched = referenceMatch())) reason = refRefusal(matched);
if (reason)
  console.log(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }),
  );
'''


# A no-recipe baseline's PATH stand-ins only stop a bare name. This refuses a command that names the
# harness by relative or absolute path, matched as text like /tmp above.
RECIPE_GUARD = r'''
const RECIPE_REFUSAL =
  'mm-harness and recipe-runner are disabled for this no-recipe baseline trial, by any path';
const RECIPE_PATH = /[\\/](?:mm-harness|recipe-runner)(?![\w\/-]|\.\w)/i;
const recipeRefused = (command) => typeof command === 'string' && RECIPE_PATH.test(command);
'''


def guard_source(checkout, runner_guard):
    return ''.join([TMP_GUARD, 'const CHECKOUT = ', json.dumps(str(checkout)), ';\n', REF_GUARD,
                    runner_guard])


def pi_guard(checkout, no_recipes=False):
    guard = guard_source(checkout, PI_TMP_GUARD)
    if not no_recipes:
        return guard
    # One more handler: Pi blocks a call when any handler does.
    entry = 'export default function blindTmpGuard(pi) {\n'
    return guard.replace(entry, RECIPE_GUARD + '\n' + entry + '''  pi.on('tool_call', (event) =>
    event.toolName === 'bash' && recipeRefused(event.input?.command)
      ? { block: true, reason: RECIPE_REFUSAL }
      : undefined,
  );
''')


def claude_guard(checkout, no_recipes=False, egress_allowlist=()):
    guard = guard_source(checkout, CLAUDE_TMP_GUARD).replace(
        'EGRESS_ALLOWLIST',
        json.dumps([entry.lower().rstrip('.') for entry in egress_allowlist]),
    )
    if not no_recipes:
        return guard
    # The trial's reviewer runs this file too, outside the worker's boundary: it keeps its tools.
    condition = 'if (process.env.FARMSLOT_BLIND_TRIAL && tool === \'WebSearch\') {'
    return guard.replace(condition, RECIPE_GUARD + '''if (process.env.FARMSLOT_BLIND_TRIAL && commands.some(recipeRefused))
  reason = RECIPE_REFUSAL;
else ''' + condition)


def url_hostname(value):
    if not isinstance(value, str):
        return ''
    trimmed = value.strip()
    if not trimmed:
        return ''
    candidate = trimmed if '://' in trimmed else 'http://' + trimmed
    try:
        host = urlsplit(candidate).hostname or ''
    except ValueError:
        return ''
    return host.strip().lower().strip('[]').rstrip('.')


def compute_egress_allowlist(spec, pi_home):
    hosts = []
    seen = set()

    def add(entry):
        normalized = str(entry or '').strip().lower().strip('[]').rstrip('.')
        if not normalized or normalized in seen:
            return
        seen.add(normalized)
        hosts.append(normalized)

    for entry in DEFAULT_EGRESS_ALLOWLIST_HOSTS:
        add(entry)
    for var in EGRESS_ENDPOINT_ENV_VARS:
        add(url_hostname(os.environ.get(var, '')))
    # Match scripts/runners/pi-farmslot-providers.mjs Ollama enablement and precedence.
    if os.environ.get('FARMSLOT_PI_OLLAMA') != '0':
        ollama = (
            os.environ.get('FARMSLOT_PI_OLLAMA_URL')
            or os.environ.get('OLLAMA_BASE_URL')
            or os.environ.get('OLLAMA_HOST')
            or ''
        )
        add(url_hostname(ollama))
    models_file = pi_home / 'models.json'
    if models_file.is_file():
        try:
            models = json.loads(models_file.read_text(encoding='utf-8'))
            providers = models.get('providers') if isinstance(models, dict) else None
            if isinstance(providers, dict):
                for provider in providers.values():
                    if isinstance(provider, dict):
                        add(url_hostname(provider.get('baseUrl', '')))
        except (OSError, ValueError):
            pass
    for raw in [os.environ.get('FARMSLOT_BLIND_EGRESS_ALLOWLIST', ''), *(spec.get('egressAllowlist') or [])]:
        for part in str(raw).split(','):
            part = part.strip()
            if not part:
                continue
            add(url_hostname(part) if '://' in part else part)
    return hosts


def check_pi_agent_dir(spec, capsule):
    # A configured home inside an operator store would hand the trial the operator's logins.
    configured = os.environ.get('PI_CODING_AGENT_DIR')
    if not configured:
        return
    home = Path(os.path.expanduser(configured)).resolve()
    if any(inside(home, Path(p).resolve()) for p in host_secret_paths(spec, capsule)):
        raise RuntimeError('Blind trial PI_CODING_AGENT_DIR %s is inside an operator credential store; '
                           'unset it so the trial uses its own Pi home' % json.dumps(configured))


# Never copy a value under a credential-like key, at any depth: apiKey, headers,
# accessToken, client_secret and the like. Schema fields such as maxTokensField stay.
PI_SECRET_KEY = re.compile(r'(key|token|secret|password|passwd|credentials?|cookie|auth|authorization|bearer|headers?)$')
PI_PROVIDER_TOKEN = re.compile(r'^(sk-|gh[pos]_|github_pat_|xox[bp]-|glpat-|hf_|xai-|fw_|AIza|AKIA|ATATT)')


def credential_shaped(value):
    # credential-redaction.ts isSecretValue: provider shapes, or 16+ characters
    # mixing two of lowercase, uppercase and digits. References, URLs and paths are not.
    if PI_PROVIDER_TOKEN.match(value):
        return True
    if '$' in value or re.search(r'\s', value) or re.match(r'^[a-z][\w+.-]*://', value, re.I):
        return False
    if re.fullmatch(r'[~.]?/?[\w.-]+(/[\w.-]+)+/?', value):
        return False
    return len(value) >= 16 and sum(bool(re.search(c, value)) for c in ['[a-z]', '[A-Z]', '[0-9]']) >= 2


def scrub_pi_value(value):
    if isinstance(value, dict):
        return {k: scrub_pi_value(v) for k, v in value.items()
                if not PI_SECRET_KEY.search(re.sub(r'[^a-z]', '', k.lower())) and not (isinstance(v, str) and credential_shaped(v))}
    if isinstance(value, list):
        return [scrub_pi_value(v) for v in value if not (isinstance(v, str) and credential_shaped(v))]
    return value


def strip_json_comments(text):
    # Pi's models.json loader (pi-coding-agent utils/json.js stripJsonComments):
    # drop // line comments and trailing commas, leaving string literals intact.
    string = r'"(?:\\.|[^"\\])*"'
    text = re.sub(string + r'|//[^\n]*', lambda m: m.group(0) if m.group(0)[0] == '"' else '', text)
    return re.sub(string + r'|,(\s*[}\]])', lambda m: m.group(1) if m.group(1) is not None else m.group(0), text)


def private_dir(path):
    # The worker can rename entries in its own Pi home; never follow a link it planted.
    info = os.lstat(path)
    if os.path.islink(path) or not os.path.isdir(path) or info.st_uid != os.getuid():
        raise RuntimeError('Blind trial Pi home is not a private directory')


def open_private_dir(path):
    # Everything below goes through this descriptor, so replacing the path later redirects nothing.
    try:
        directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        raise RuntimeError('Blind trial Pi home is not a private directory') from None
    if os.fstat(directory).st_uid != os.getuid():
        os.close(directory)
        raise RuntimeError('Blind trial Pi home is not a private directory')
    return directory


def write_private_file(directory, target, text):
    # A fresh exclusive temporary file, never an existing path or link, then an
    # atomic rename that replaces any link at target.
    name = '.%s.%s.pending' % (target.lstrip('.').split('.')[0], os.urandom(8).hex())
    handle = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    with os.fdopen(handle, 'w') as file:
        file.write(text)
    os.replace(name, target, src_dir_fd=directory, dst_dir_fd=directory)


def write_blind_pi_models(target):
    # The extension keeps the operator's static model definitions for its
    # providers (preservePiStaticModels). Copy only those definitions: keys are
    # env references, and headers or any credential-like field are dropped.
    keys = dict(PI_STATIC_PROVIDER_KEYS)
    keys[os.environ.get('FARMSLOT_PI_ROUTER_ID') or 'router'] = 'FARMSLOT_PI_ROUTER_KEY'
    try:
        text = (Path.home() / '.pi/agent/models.json').read_text()
        providers = json.loads(strip_json_comments(text)).get('providers', {})
        static = {}
        for name, key in keys.items():
            provider = providers.get(name)
            if not isinstance(provider, dict):
                continue
            url = urlsplit(provider.get('baseUrl') or '')
            if url.username or url.password or url.query or url.fragment:
                continue  # A URL can embed a credential; the extension supplies the endpoint.
            entry = {field: provider[field] for field in PI_STATIC_PROVIDER_FIELDS if field in provider}
            entry['compat'] = scrub_pi_value(entry.get('compat', {}))
            entry['models'] = [{field: (model[field] if field in ('id', 'name') else scrub_pi_value(model[field]))
                                for field in PI_STATIC_MODEL_FIELDS if field in model}
                               for model in provider.get('models', []) if isinstance(model, dict)]
            static[name] = {**entry, 'apiKey': '$' + key}
    except FileNotFoundError:
        static = {}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        # Never report parser details: they can quote the operator's key bytes.
        raise RuntimeError('Cannot read the operator Pi static models for the blind trial') from None
    directory = open_private_dir(target.parent)
    try:
        write_private_file(directory, target.name, json.dumps({'providers': static}, indent=1) + '\n')
    finally:
        os.close(directory)


def write_blind_pi_guard(extensions, checkout, no_recipes=False):
    extensions.mkdir(mode=0o700, exist_ok=True)
    directory = open_private_dir(extensions)
    try:
        write_private_file(directory, PI_TMP_GUARD_NAME, pi_guard(checkout, no_recipes))
    finally:
        os.close(directory)


def host_secret_paths(spec, capsule):
    home = Path.home()
    repo = Path(spec['repo']).resolve()
    denied = [home / name for name in HOME_SECRET_STORES] + sorted(gateway_homes())
    # Other trials' Pi homes in this slot runtime.
    denied += [blind_pi_home(spec, capsule)[0]]
    # The gateway passes the node's farm home, data, archive and run roots.
    denied += [Path(os.path.expanduser(p)) for p in spec.get('hostDeniedRoots', [])]
    if len(repo.parts) > 3 and repo.parts[1] == 'Volumes':
        volume = Path(*repo.parts[:3])
        denied += [p for name in VOLUME_SECRET_STORES
                   for p in (volume.glob(name) if '*' in name else [volume / name])]
    # Node-local additions from the machine environment, colon separated.
    denied += [Path(os.path.expanduser(p))
               for p in os.environ.get('FARMSLOT_BLIND_DENIED_PATHS', '').split(':') if p]
    return denied


def shared_temp_roots():
    return ['/tmp', '/var/tmp', '/var/folders', tempfile.gettempdir()]


def capture_helper(spec):
    # The file the node service runs (host-services/node-capture-helper.ts), resolved. Never one
    # in shared temp or a blind capsule: another run can replace or remove those.
    value = spec.get('captureHelper')
    if not isinstance(value, str) or not os.path.isabs(value):
        return None
    real = os.path.realpath(value)
    if not os.path.isfile(real) or not os.access(real, os.X_OK):
        return None
    # By directory identity: the volume may ignore case, and /private/TMP is then /private/tmp.
    shared = set()
    for root in shared_temp_roots():
        try:
            found = os.stat(root)
        except FileNotFoundError:
            continue  # A root this host lacks contains nothing.
        shared.add((found.st_dev, found.st_ino))
    for parent in Path(real).parents:
        found = os.stat(parent)
        if (found.st_dev, found.st_ino) in shared or parent.name.lower() == '.farmslot-blind-evals':
            return None
    return real


IDB_DISCOVERY_S = 30


def idb_python(candidate, deadline):
    # The Python that runs one idb script, read from its shebang (pipx writes a #!/bin/sh line
    # that execs the venv Python for paths with spaces), if it imports idb.
    try:
        with open(candidate, 'rb') as script:
            lines = script.read(4096).decode(errors='replace').splitlines()[:2] + ['', '']
    except OSError:
        return None  # Removed or unreadable since the listing: not a client to run.
    command = lines[0][2:].split() if lines[0].startswith('#!') else []
    if command == ['/bin/sh']:
        pipx = re.fullmatch("'''exec' '([^']+)' \"\\$0\" \"\\$@\"", lines[1])
        command = [pipx.group(1)] if pipx else []
    if command[:1] == ['/usr/bin/env'] and len(command) == 2:
        command = [shutil.which(command[1]) or '']
    python = command[0] if len(command) == 1 else ''
    if not os.path.isabs(python) or not os.path.isfile(python) or not os.access(python, os.X_OK):
        return None
    check = ('import importlib.util, sys\ndel sys.path[0]\n'
             'import idb.common.constants as c\n'
             'missing = [n for n in %r if not isinstance(getattr(c, n, None), str)]\n'
             'missing or importlib.util.find_spec("idb.cli.main") is None or print("idb found")'
             % IDB_CONSTANTS)
    try:
        found = subprocess.run([python, '-E', '-B', '-c', check], cwd='/', capture_output=True,
                               text=True, timeout=max(deadline - time.monotonic(), 0.1))
    except (OSError, subprocess.TimeoutExpired):
        # An interpreter that cannot start, or not within the discovery bound, runs no client.
        return None
    # Any other output: whatever ran is not a Python with idb.
    return python if found.returncode == 0 and found.stdout == 'idb found\n' else None


def write_idb_wrapper(capsule):
    # A node without idb gets no wrapper, and adapter-rn skips the missing RECIPE_RN_IDB_PATH file
    # as it does an unset path. An idb this cannot redirect gets a refusing stand-in, so neither
    # adapter-rn nor PATH falls back to the shared /tmp/idb client.
    wrapper = capsule / 'boundary/bin/idb'
    wrapper.unlink(missing_ok=True)
    own = wrapper.resolve()
    found = [Path(d) / 'idb' for d in os.environ.get('PATH', '').split(os.pathsep) if d]
    for value in IDB_LOCATIONS:
        found += [Path(p) for p in sorted(glob.glob(os.path.expanduser(value)))]
    clients = {p.resolve(): None for p in found if p.is_file() and os.access(p, os.X_OK)}
    clients.pop(own, None)
    if not clients:
        return
    deadline = time.monotonic() + IDB_DISCOVERY_S
    for client in clients:
        python = idb_python(client, deadline) if time.monotonic() < deadline else None
        if python:
            break
    else:
        wrapper.write_text(IDB_REFUSAL)
        wrapper.chmod(0o700)
        return
    temporary = worker_temp(capsule)
    state, broker = str(temporary / 'idb'), str(temporary / 'broker')
    main = IDB_MAIN % {'broker': json.dumps(broker), 'state': json.dumps(state)}
    wrapper.write_text(IDB_WRAPPER % {'state': shlex.quote(state), 'python': shlex.quote(python),
                                      'main': shlex.quote(main)})
    wrapper.chmod(0o700)


def worker_temp(capsule):
    link = capsule / 'boundary/tmp'
    directory = link.resolve()
    if (not link.is_symlink() or directory.parent != Path('/private/tmp')
            or not re.fullmatch(r'fs-blind-[a-z0-9_]+', directory.name) or not directory.is_dir()
            or directory.stat().st_uid != os.getuid() or directory.stat().st_mode & 0o077):
        raise RuntimeError('Blind worker temporary directory is not private')
    return directory


def owned_pids(owned):
    listing = subprocess.run(['/bin/ps', '-axww', '-o', 'pid=,command='], capture_output=True)
    if listing.returncode != 0:
        # Without a process listing a live process cannot be ruled out; keep the hold.
        raise RuntimeError('Cannot list processes to stop blind trial processes')
    pids = []
    for line in listing.stdout.decode(errors='replace').splitlines():
        pid, _, command = line.strip().partition(' ')
        if owned(command.split(' ')):
            pids.append(int(pid))
    return pids


TRIAL_BROWSER_LOCK_WAIT_S = 180


def trial_browser_lock(capsule):
    # One advisory lock per capsule serializes the trial browser start
    # (blind-trial-browser.ts) with restore. It lives in the capsule boundary,
    # outside the worker temp directory, and the kernel releases it when its
    # holder exits, so an interrupted start leaves nothing to take over.
    fd = os.open(capsule / 'boundary/trial-browser.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    deadline = time.monotonic() + TRIAL_BROWSER_LOCK_WAIT_S
    waiting = False
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except BlockingIOError:
            pass  # Another start or restore holds it; wait within the bound.
        if time.monotonic() > deadline:
            os.close(fd)
            raise RuntimeError('A blind trial browser start or restore still holds the capsule')
        if not waiting:
            waiting = True
            print('waiting for the blind trial browser lock', file=sys.stderr, flush=True)
        time.sleep(0.2)


def start_trial_browser(request):
    # Runs the start holding the capsule lock on fd 9 for its whole
    # life. The temp allocation is checked under the lock: after restore removed
    # it, no start runs. The start closes fd 9 for the browser it spawns.
    capsule = Path(request['capsule'])
    lock = trial_browser_lock(capsule)
    if not (capsule / 'boundary/tmp').exists():
        raise RuntimeError('The trial temp directory is gone')
    worker_temp(capsule)
    os.dup2(lock, 9)
    os.execv('/bin/sh', ['/bin/sh', '-c', request['command']])


def stop_owned(owned, label):
    for sig in [signal.SIGTERM, signal.SIGKILL]:
        pids = owned_pids(owned)
        if not pids:
            return
        for pid in pids:
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass  # It exited between the listing and the signal.
        for _ in range(50):
            time.sleep(0.1)
            if not owned_pids(owned):
                return
    raise RuntimeError('%s %s did not stop' % (label, owned_pids(owned)))


def stop_trial_browser(directory):
    # The gateway starts the trial browser from the worker temp directory
    # (blind-trial-browser.ts). Stop the browser, and every helper or
    # replacement running with its profile, before that directory goes. The
    # worker can rewrite its pid record, so the profile in each process's
    # arguments is the ownership evidence; a process without it is never
    # signalled.
    profile = '--user-data-dir=' + str(directory / 'farmslot-trial-browser/profile')
    stop_owned(lambda arguments: profile in arguments, 'Blind trial browser')


def stop_idb_companions(directory):
    # boundary/bin/idb starts each idb_companion detached, so it outlives the worker, bound to a
    # socket in this broker. The companion and that socket argument are the ownership evidence.
    broker = str(directory / 'broker') + '/'
    def owned(arguments):
        return any(os.path.basename(a) == 'idb_companion' for a in arguments) and any(
            flag == '--grpc-domain-sock' and value.startswith(broker)
            and value.endswith('_companion.sock') and '/' not in value[len(broker):]
            for flag, value in zip(arguments, arguments[1:]))
    stop_owned(owned, 'Blind trial idb companion')


def remove_worker_temp(capsule):
    link = capsule / 'boundary/tmp'
    if not link.exists():
        return
    # Held through teardown: a start in flight finishes first, and none follows.
    lock = trial_browser_lock(capsule)
    try:
        if link.exists():
            stop_trial_browser(worker_temp(capsule))
            stop_idb_companions(worker_temp(capsule))
            shutil.rmtree(worker_temp(capsule))
            link.unlink()
    finally:
        os.close(lock)


def inside(path, root):
    return path == root or root in path.parents


def proof_scope(spec):
    repo = Path(spec['repo']).resolve()
    scope = spec['proofBoundary']
    task = Path(scope['currentTask']).resolve()
    task_root = Path(scope['taskRoot']).resolve()
    if task == task_root or not inside(task, task_root) or not inside(task, repo):
        raise RuntimeError('Proof task layout overlaps product or hidden inputs')
    denied = [task_root] + [Path(p).resolve() for p in scope['deniedRoots'] if Path(p).exists()]
    if any(inside(task, p) or inside(p, task) for p in denied[1:]):
        raise RuntimeError('Proof task overlaps gateway reference material')
    pinned = [repo / '.git', task / 'inputs', task / 'assets', task / 'TASK.md', task / 'mark']
    provenance = task / 'artifacts/harness-provenance.json'
    if provenance.exists():
        receipt = json.loads(provenance.read_text())
        pin = Path(receipt['pin']).resolve()
        if inside(task, pin) or inside(pin, task) or inside(repo, pin):
            raise RuntimeError('Proof task pin overlaps a writable root')
        pinned += [pin, provenance]
    runtime = [Path(p).resolve() for p in scope['runtimeRoots']]
    tracked = [repo / p.decode() for p in git(repo, 'ls-files', '-z').stdout.split(b'\0') if p]
    for root in [task] + runtime:
        if root == repo or not inside(root, repo) or any(inside(p, root) or inside(root, p) for p in tracked + [repo / '.git']):
            raise RuntimeError('Proof writable root overlaps tracked product or Git inputs')
        if git(repo, 'check-ignore', '--quiet', '--no-index', str(root.relative_to(repo)) + '/', check=False).returncode:
            raise RuntimeError('Proof writable root must be a gitignored task or runtime cache')
    if any(inside(p, root) or inside(root, p) for root in runtime for p in pinned + [task_root]):
        raise RuntimeError('Proof runtime cache overlaps pinned or task inputs')
    return {'task': task, 'pinned': pinned}


QA_INPUT_RESERVED_NAMES = frozenset({
    'bug-input.json',
    'handoff.json',
    'qa.json',
    'recipe-binding.json',
    'runtime-capability-catalog.json',
    'worker-terminal-contract.json',
    'plan.md',
    'template-provenance.json',
})
QA_WORKER_INPUT_NAME_RE = re.compile(
    r'^(?:qa-[a-z0-9._-]+\.(?:md|json)|smoke-[a-z0-9._-]+\.(?:md|json))$'
)


def input_digests(roots):
    result = {}
    for name in roots:
        root = Path(name)
        if root.is_symlink():
            raise RuntimeError('Proof input symbolic links are forbidden')
        if not root.exists():
            result[name] = None
            continue
        files = sorted(root.rglob('*')) if root.is_dir() else [root]
        for file in files:
            if file.is_symlink():
                raise RuntimeError('Proof input symbolic links are forbidden')
            if file.is_file():
                result[str(file)] = hashlib.sha256(file.read_bytes()).hexdigest()
    return result


def task_md_metadata(path):
    if path.is_symlink():
        raise RuntimeError('Proof input symbolic links are forbidden')
    if not path.is_file():
        return None
    data = path.read_bytes()
    return {
        'path': str(path),
        'size': len(data),
        'sha256': hashlib.sha256(data).hexdigest(),
        'endedWithNewline': data.endswith(b'\n'),
    }


def scan_proof_roots(roots):
    missing, files, dirs = set(), {}, set()
    for name in roots:
        root = Path(name)
        if root.is_symlink():
            raise RuntimeError('Proof input symbolic links are forbidden')
        if not root.exists():
            missing.add(name)
            continue
        if root.is_dir():
            dirs.add(str(root))
            for entry in sorted(root.rglob('*')):
                if entry.is_symlink():
                    raise RuntimeError('Proof input symbolic links are forbidden')
                if entry.is_dir():
                    dirs.add(str(entry))
                elif entry.is_file():
                    files[str(entry)] = entry
                else:
                    raise RuntimeError('Proof input bytes changed')
        elif root.is_file():
            files[str(root)] = root
        else:
            raise RuntimeError('Proof input bytes changed')
    return missing, files, dirs


def verify_proof_inputs(frozen):
    if 'taskMd' not in frozen or 'inputsDir' not in frozen:
        if frozen['inputs'] != input_digests(frozen['roots']):
            raise RuntimeError('Proof input bytes changed')
        return
    frozen_inputs = frozen['inputs']
    task_md = frozen['taskMd']
    task_md_path = task_md['path'] if isinstance(task_md, dict) else None
    inputs_dir = Path(frozen['inputsDir'])
    missing, files, dirs = scan_proof_roots(frozen['roots'])
    if 'dirs' in frozen:
        expected_dirs = set(frozen['dirs'])
        allowed_new_dirs = {str(inputs_dir)} if frozen_inputs.get(str(inputs_dir)) is None else set()
        if (expected_dirs - dirs) or (dirs - expected_dirs - allowed_new_dirs):
            raise RuntimeError('Proof input bytes changed')
    else:
        for directory in dirs:
            dir_path = Path(directory)
            if dir_path != inputs_dir and inside(dir_path, inputs_dir) and not any(
                inside(Path(path_str), dir_path)
                for path_str, digest in frozen_inputs.items()
                if digest is not None
            ):
                raise RuntimeError('Proof input bytes changed')
    for path_str, expected in frozen_inputs.items():
        if expected is None:
            if path_str == str(inputs_dir):
                if path_str in files:
                    raise RuntimeError('Proof input bytes changed')
            elif path_str not in missing:
                raise RuntimeError('Proof input bytes changed')
    if task_md is not None:
        if task_md_path not in files:
            raise RuntimeError('Proof input bytes changed')
        actual_bytes = files[task_md_path].read_bytes()
        frozen_size = task_md['size']
        if len(actual_bytes) < frozen_size:
            raise RuntimeError('Proof input bytes changed')
        if hashlib.sha256(actual_bytes[:frozen_size]).hexdigest() != task_md['sha256']:
            raise RuntimeError('Proof input bytes changed')
        if len(actual_bytes) > frozen_size and not task_md['endedWithNewline']:
            if actual_bytes[frozen_size:frozen_size + 1] not in (b'\n', b'\r'):
                raise RuntimeError('Proof input bytes changed')
    for path_str, expected_sha in frozen_inputs.items():
        if expected_sha is None or path_str == task_md_path:
            continue
        if path_str not in files:
            raise RuntimeError('Proof input bytes changed')
        if hashlib.sha256(files[path_str].read_bytes()).hexdigest() != expected_sha:
            raise RuntimeError('Proof input bytes changed')
    for path_str, file_path in files.items():
        if frozen_inputs.get(path_str) is not None:
            continue
        if (file_path.parent != inputs_dir
                or file_path.name in QA_INPUT_RESERVED_NAMES
                or QA_WORKER_INPUT_NAME_RE.fullmatch(file_path.name) is None):
            raise RuntimeError('Proof input bytes changed')


def freeze_proof_inputs(spec):
    scope = proof_scope(spec)
    # Pinned executable bytes are already verified by task init and too large to rehash
    # per verify; the small admitted task inputs are rehashed at dispatch and first output.
    roots = [str(p) for p in scope['pinned'] if p != Path(spec['repo']).resolve() / '.git'
             and (inside(p, scope['task']))]
    task_md = scope['task'] / 'TASK.md'
    inputs_dir = scope['task'] / 'inputs'
    file = Path(spec['capsule']) / 'proof-inputs.json'
    if file.exists():
        existing = json.loads(file.read_text())
        if (existing.get('roots') != roots
                or existing.get('scope') != spec['proofBoundary']
                or ('inputsDir' in existing and existing.get('inputsDir') != str(inputs_dir))):
            raise RuntimeError('Proof input identity changed')
        verify_proof_inputs(existing)
        return
    _, _, frozen_dirs = scan_proof_roots(roots)
    frozen = {
        'roots': roots,
        'inputs': input_digests(roots),
        'dirs': sorted(frozen_dirs),
        'taskMd': task_md_metadata(task_md),
        'inputsDir': str(inputs_dir),
        'scope': spec['proofBoundary'],
    }
    save(file, frozen)


def listed_paths(result):
    # Bounded detail: the count and the first few paths, never an unbounded listing.
    paths = [os.fsdecode(p) for p in result.stdout.split(b'\0') if p]
    shown = ', '.join(p[:200] for p in paths[:5])
    return '%d path%s: %s%s' % (len(paths), '' if len(paths) == 1 else 's', shown,
                                 ', ...' if len(paths) > 5 else '')


SCRUBBED_IDENTITY_NAME = 'Farmslot Blind Eval'
SCRUBBED_IDENTITY_EMAIL = 'blind@farmslot.invalid'
SCRUBBED_IDENTITY_DATE = '946684800 +0000'
SCRUBBED_BASE_MESSAGE = 'Blind proof base snapshot'
SCRUBBED_HEAD_MESSAGE = 'Blind proof implementation snapshot'


def scrubbed_proof(spec):
    proof = spec.get('proof')
    if not proof:
        return None
    keys = ('baseTreeSha', 'scrubbedBaseSha', 'scrubbedHeadSha')
    present = [bool(proof.get(k)) for k in keys]
    if any(present) and not all(present):
        raise RuntimeError('Scrubbed proof metadata is incomplete')
    return proof if all(present) else None


def proof_source_mismatch(spec):
    repo, proof = Path(spec['repo']), spec['proof']
    scrubbed = scrubbed_proof(spec)
    expected_head = scrubbed['scrubbedHeadSha'] if scrubbed else proof['headSha']
    if spec['baseSha'] != expected_head:
        return 'baseSha %s is not the proof head %s' % (spec['baseSha'], expected_head)
    checks = [('HEAD', expected_head), ('HEAD^{tree}', proof['treeSha'])]
    if scrubbed:
        checks.append((scrubbed['scrubbedBaseSha'] + '^{tree}', scrubbed['baseTreeSha']))
    for rev, expected in checks:
        actual = git(repo, 'rev-parse', '--verify', '--quiet', rev, check=False).stdout.decode().strip()
        if actual != expected:
            return '%s is %s, expected %s' % (rev, actual or 'unresolved', expected)
    if scrubbed:
        for real_sha in [proof['headSha'], proof['baseSha']]:
            if real_sha not in (scrubbed['scrubbedBaseSha'], scrubbed['scrubbedHeadSha']):
                if git(repo, 'cat-file', '-e', real_sha, check=False).returncode == 0:
                    return 'original proof commit %s is exposed in the blind trial' % real_sha
    # --exit-code reports a difference as 1; any other failure is Git's own error.
    for name, args in [('staged diff', ['--cached', 'HEAD']), ('unstaged diff', [])]:
        result = git(repo, 'diff', '--exit-code', '--name-only', '-z', *args, '--', check=False)
        if result.returncode == 1:
            return '%s (%s)' % (name, listed_paths(result))
        if result.returncode:
            return '%s failed: %s' % (name, result.stderr.decode(errors='replace').strip()[:300])
    untracked = git(repo, 'ls-files', '-z', '--others', '--exclude-standard')
    if untracked.stdout.strip(b'\0'):
        return 'untracked files (%s)' % listed_paths(untracked)
    return None


def verify_proof_source(spec):
    repo, proof = Path(spec['repo']), spec['proof']
    scrubbed = scrubbed_proof(spec)
    commits = ([scrubbed['scrubbedBaseSha'], scrubbed['scrubbedHeadSha']]
               if scrubbed else [proof['baseSha'], proof['headSha']])
    for sha in commits:
        git(repo, 'cat-file', '-e', sha + '^{commit}')
    mismatch = proof_source_mismatch(spec)
    if mismatch:
        raise RuntimeError('Proof implementation changed: ' + mismatch)


def flagged_entries(repo):
    # Entries the index marks skip-worktree or assume-unchanged may hold real local
    # edits that Git neither reports nor protects; every other entry has a stat cache.
    listed = git(repo, 'ls-files', '-v', '-z').stdout.split(b'\0')
    return [os.fsdecode(entry[2:]) for entry in listed if entry and not entry.startswith(b'H ')]


def checkout_stale_entries(repo, capsule):
    # The original index can call a file unchanged by a stale stat cache: a working-copy
    # block staged through a clean filter, whose index (the stripped blob, the file's stat)
    # outlived the filter config (Extension's .prettierignore after a trial restore).
    # Git already treats those bytes as the committed blob, and read-tree skipped them.
    # The prepared index has no stat cache and no local filters, so it compares bytes:
    # keep the original bytes in the capsule, then write the proof tree's exact bytes.
    stale = [p for p in git(repo, 'diff', '--name-only', '-z', '--ignore-submodules=all').stdout.split(b'\0') if p]
    for rel in map(os.fsdecode, stale):
        if os.path.lexists(repo / rel):
            kept = capsule / 'stale-originals' / rel
            kept.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(repo / rel, kept, follow_symlinks=False)
    if stale:
        git(repo, 'checkout-index', '-f', '-z', '--stdin', input=b'\0'.join(stale) + b'\0')
    return [os.fsdecode(p) for p in stale]


def prepare_boundary(spec, capsule):
    root = capsule / 'boundary'
    (root / 'gh-config').mkdir(parents=True, exist_ok=True)
    # Empty ZDOTDIR: worker zsh shells read no startup files.
    (root / 'shell').mkdir(exist_ok=True)
    (root / 'bin').mkdir(exist_ok=True)
    # The launch selects this trial's Pi home (blind-environment.md), reusing the
    # operator's managed fd/rg binaries read-only.
    homes, pi = blind_pi_home(spec, capsule)
    pi.mkdir(mode=0o700, parents=True, exist_ok=True)
    for directory in [homes, pi]:
        private_dir(directory)
    tools = Path.home() / '.pi/agent/bin'
    if tools.is_dir() and not os.path.lexists(pi / 'bin'):
        (pi / 'bin').symlink_to(tools)
    if not (root / 'pi-agent').is_symlink():
        (root / 'pi-agent').symlink_to(pi)
    check_pi_agent_dir(spec, capsule)
    # This runs in the worker's launch environment; the launch drops any other inherited value.
    (root / 'pi-configured').write_text(os.environ.get('PI_CODING_AGENT_DIR', ''))
    write_blind_pi_models(pi / 'models.json')
    egress_allowlist = compute_egress_allowlist(spec, pi)
    allowlist_file = root / 'egress-allowlist'
    allowlist_file.write_text(','.join(egress_allowlist) + '\n', encoding='utf-8')
    (root / NODE_EGRESS_GUARD_NAME).write_text(NODE_EGRESS_GUARD.lstrip('\n'), encoding='utf-8')
    checkout, no_recipes = Path(spec['repo']).resolve(), bool(spec.get('noRecipes'))
    write_blind_pi_guard(pi / 'extensions', checkout, no_recipes)
    (root / CLAUDE_TMP_GUARD_NAME).write_text(claude_guard(checkout, no_recipes, egress_allowlist))
    # Keep socket paths below sockaddr_un's macOS limit even for deep capsules.
    temporary = root / 'tmp'
    if not temporary.is_symlink():
        temporary.symlink_to(tempfile.mkdtemp(prefix='fs-blind-', dir='/private/tmp'))
    broker = worker_temp(capsule) / 'broker'
    broker.mkdir(mode=0o700, exist_ok=True)
    if broker.is_symlink() or broker.stat().st_uid != os.getuid() or broker.stat().st_mode & 0o077:
        raise RuntimeError('Blind worker broker directory is not private')
    # PATH finds this ps first: it refuses the forms that print other processes' environments.
    (root / 'bin/ps').write_text(PS_WRAPPER)
    (root / 'bin/ps').chmod(0o700)
    # Bare macOS mktemp ignores TMPDIR. Workers find this wrapper first on PATH.
    (root / 'bin/mktemp').write_text(MKTEMP_WRAPPER)
    (root / 'bin/mktemp').chmod(0o700)
    attempts = shlex.quote(str(root / 'attempts.log'))
    (root / 'bin/git').write_text(GIT_WRAPPER.replace('ATTEMPTS', attempts)
                                  .replace('GIT_WRAPPER_PATH', shlex.quote(str(root / 'bin/git'))))
    (root / 'bin/git').chmod(0o700)
    write_idb_wrapper(capsule)
    script = BOUNDARY_SCRIPT.replace('ATTEMPTS', attempts)
    for name in ['gh', 'deny']:
        (root / 'bin' / name).write_text(script)
        (root / 'bin' / name).chmod(0o700)
    egress_log = str(root / 'egress-attempts.log')
    for name in ['curl', 'wget']:
        wrapper_path = root / 'bin' / name
        wrapper_path.write_text(
            HTTP_CLIENT_WRAPPER
            .replace('WRAPPER_PATH_LITERAL', repr(str(wrapper_path)))
            .replace('ALLOWLIST_FILE_LITERAL', repr(str(allowlist_file)))
            .replace('EGRESS_LOG_LITERAL', repr(egress_log))
            .replace('ATTEMPTS_LITERAL', repr(str(root / 'attempts.log'))),
            encoding='utf-8',
        )
        wrapper_path.chmod(0o700)
    for name in NO_RECIPE_COMMANDS if spec.get('noRecipes') else []:
        (root / 'bin' / name).write_text(NO_RECIPE_SCRIPT)
        (root / 'bin' / name).chmod(0o700)
    # First on PATH, and what the launch exports as CAPTURE_HELPER_PATH.
    (root / 'bin/capture-helper').unlink(missing_ok=True)
    if capture_helper(spec):
        (root / 'bin/capture-helper').symlink_to(capture_helper(spec))
    # With tmp, where the host's shared capture-helper broker may write for this trial. Tasks can
    # be written after this, so the link may dangle; a proof dispatch keeps the one from preparation.
    if spec.get('taskRoot'):
        (root / 'tasks').unlink(missing_ok=True)
        (root / 'tasks').symlink_to(spec['taskRoot'])
    if spec.get('proofBoundary'):
        freeze_proof_inputs(spec)
    # Preserve the endpoint across retained dispatch and task regeneration. Never
    # turn a configured slot/operator/gateway endpoint into an exemption.
    state_file = capsule / 'state.json'
    state = json.loads(state_file.read_text())
    denied = gateway_network_ports()
    denied |= {boundary_port(p) for p in spec.get('slotResourcePorts', {}).values()}
    port = state.get('browserCdpPort')
    if port is not None and boundary_port(port) in denied:
        raise RuntimeError('Blind browser CDP port now overlaps a protected endpoint')
    if port is None:
        for _ in range(100):
            with socket.socket() as probe:
                probe.bind(('127.0.0.1', 0))
                port = probe.getsockname()[1]
            if port not in denied:
                break
        else:
            raise RuntimeError('Cannot allocate a separate blind browser CDP port')
        state['browserCdpPort'] = port
        save(state_file, state)
    return port


def refused_git_transport(trace):
    # Git refuses the isolated repository's transports before any stand-in runs;
    # its trace records the refusal and the command that tried, whichever git ran.
    if not trace.exists():
        return ''
    argv = {}
    with trace.open(errors='replace') as lines:
        for line in lines:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get('event') == 'start':
                # boundary/bin/git starts the real Git by its absolute path.
                argv[event.get('sid')] = ' '.join(['git'] + (event.get('argv') or [])[1:])
            elif event.get('event') == 'error' and event.get('fmt') == "transport '%s' not allowed":
                return argv.get(event.get('sid'), 'git') + ': ' + str(event.get('msg'))
    return ''


def without_credentials(text):
    # A URL can carry a token in its user part, its query or its fragment.
    text = re.sub(r'(://)[^/@\s]*@', r'\1', text)
    return re.sub(r'(://[^?#\s]*)[?#]\S*', r'\1', text)


def probe(spec):
    # Minute zero, before any worker: what the isolated history exposes, recorded as trial evidence.
    repo, base = Path(spec['repo']), spec['baseSha']
    refs = [line.split(' ', 1) for line in
            git(repo, 'for-each-ref', '--format=%(objectname) %(refname)').stdout.decode().splitlines()]
    state = json.loads((Path(spec['capsule']) / 'state.json').read_text())
    original = Path(spec['capsule']) / 'original.entry' if state['originalIsDirectory'] else Path(state['originalDirectory'])
    url = git(repo, 'config', '--get', 'remote.origin.url', git_dir=original, check=False).stdout.decode().strip()
    # The transport refusal happens before any connection, so the probe never needs the credentials.
    url = without_credentials(url)
    # Git translates its refusal; the C locale keeps the message the gateway classifies.
    env = {**os.environ, 'GIT_TERMINAL_PROMPT': '0', 'LC_ALL': 'C', 'LANGUAGE': 'C'}
    try:
        fetch = subprocess.run(GIT + ['-C', str(repo), 'fetch', '--dry-run', url or 'origin', base],
                               capture_output=True, timeout=60, env=env)
        fetched = {'exitCode': fetch.returncode, 'stderr': fetch.stderr.decode(errors='replace').strip()[:500]}
    except subprocess.TimeoutExpired:
        fetched = {'exitCode': None, 'stderr': 'fetch did not finish within 60s'}
    return {
        'baseSha': base,
        'logAllTip': git(repo, 'log', '--all', '-1', '--format=%H').stdout.decode().strip(),
        'reachableCommits': git(repo, 'rev-list', '--all').stdout.decode().split(),
        'refsPastBase': [name for sha, name in refs if sha != base],
        'remoteRefs': [{'name': name, 'sha': sha} for sha, name in refs if name.startswith('refs/remotes/')],
        'referenceCommits': [{'sha': commit, 'readable': git(repo, 'cat-file', '-e', commit + '^{commit}',
                                                              check=False).returncode == 0}
                             for commit in spec['referenceCommits']],
        'fetch': {'url': url or 'origin', **fetched},
    }


def boundary(spec):
    port = prepare_boundary(spec, Path(spec['capsule']))
    receipt = {**verify(spec), 'browserCdpPort': port}
    return {**receipt, 'probe': probe(spec)} if spec.get('probe') else receipt


def verify(spec, worker_boundary=True):
    repo, root = Path(spec['repo']), Path(spec['capsule']) / 'boundary'
    if git(repo, 'config', '--get', 'farmslot.blindRun').stdout.decode().strip() != spec['runId']:
        raise RuntimeError('Blind trial Git ownership does not match')
    if (repo / '.git').is_symlink() or not (repo / '.git').is_dir():
        raise RuntimeError('Blind trial requires an independent Git directory')
    if (repo / '.git/objects/info/alternates').exists():
        raise RuntimeError('Blind trial Git alternates are forbidden')
    scrubbed = scrubbed_proof(spec)
    if scrubbed:
        allowed = {scrubbed['scrubbedBaseSha'], scrubbed['scrubbedHeadSha']}
    elif spec.get('proof'):
        allowed = {spec['baseSha'], spec['proof']['baseSha']}
    else:
        allowed = {spec['baseSha']}
    if set((repo / '.git/shallow').read_text().split()) != allowed:
        raise RuntimeError('Blind trial shallow base changed')
    if git(repo, 'config', '--get-regexp', r'^remote\..*\.url$', check=False).returncode == 0:
        raise RuntimeError('Blind trial remote URLs are forbidden')
    if git(repo, 'config', '--get', 'protocol.allow').stdout.decode().strip() != 'never':
        raise RuntimeError('Blind trial fetch is not disabled')
    if spec.get('proof'):
        verify_proof_source(spec)
        receipt = Path(spec['capsule']) / 'proof-inputs.json'
        if receipt.exists():
            verify_proof_inputs(json.loads(receipt.read_text()))
    for commit in spec['referenceCommits']:
        if git(repo, 'cat-file', '-e', commit + '^{commit}', check=False).returncode == 0:
            raise RuntimeError('Reference objects are available in the blind trial')
    required = ['bin/gh', 'bin/deny', 'bin/curl', 'bin/wget']
    if spec.get('noRecipes'):
        required += ['bin/' + name for name in NO_RECIPE_COMMANDS]
    if worker_boundary and (
        not all((root / name).is_file() and os.access(root / name, os.X_OK) for name in required)
        or not (root / NODE_EGRESS_GUARD_NAME).is_file()
    ):
        raise RuntimeError('Blind trial worker boundary is missing')
    attempts = root / 'attempts.log'
    attempt = attempts.read_text(errors='replace').strip().split('\n')[0] if attempts.exists() else ''
    attempt = attempt or refused_git_transport(root / 'git-trace.jsonl')
    receipt = {'status': 'isolated', 'baseSha': spec['baseSha'], 'runId': spec['runId']}
    # The gateway stores this line with the trial's result.
    return {**receipt, 'githubAttempt': without_credentials(attempt)[:500]} if attempt else receipt


def copy_local_commit_settings(repo, source, destination):
    # Retain repository-local identity/signing policy, without copying remotes,
    # fetch configuration or includes that could reopen the reference store.
    for key in ['user.name', 'user.email', 'user.signingkey', 'commit.gpgsign', 'gpg.format', 'gpg.program']:
        result = git(repo, 'config', '--local', '--get', key, git_dir=source, check=False)
        if result.returncode == 1:
            continue
        if result.returncode:
            raise RuntimeError('Cannot read the original commit configuration')
        git(repo, 'config', '--local', key, result.stdout.decode().rstrip('\n'), git_dir=destination)


def gitlinks(repo, commit, git_dir=None):
    links = {}
    for entry in git(repo, 'ls-tree', '-rz', commit, git_dir=git_dir).stdout.split(b'\0'):
        if entry.startswith(b'160000 '):
            metadata, path = entry.split(b'\t', 1)
            links[os.fsdecode(path)] = metadata.split()[2].decode()
    return links


def require_clean_submodules(repo, root):
    for path in gitlinks(repo, 'HEAD'):
        worktree = repo / path
        if not (worktree / '.git').exists():
            if worktree.is_dir() and any(worktree.iterdir()):
                raise RuntimeError('Blind trial refuses dirty submodule ' + str(worktree.relative_to(root)))
            continue  # An uninitialized, empty worktree has no local edits.
        require_clean_submodules(worktree, root)
        if git(worktree, 'status', '--porcelain', '--untracked-files=all',
               '--ignore-submodules=none').stdout.strip():
            raise RuntimeError('Blind trial refuses dirty submodule ' + str(worktree.relative_to(root)))


def prepare_submodules(repo, source, destination, snapshots, state, capsule, scrubbed=False):
    context = repo if repo.is_dir() else source
    links = [gitlinks(context, commit, git_dir=source) for commit in snapshots]
    if set(gitlinks(context, 'HEAD', git_dir=source)) - set(links[0]):
        raise RuntimeError('Blind trial cannot retain reference-only submodule worktrees')
    if not any(links):
        return
    if any(set(item) != set(links[0]) for item in links):
        raise RuntimeError('Blind trial requires matching submodule paths in admitted snapshots')
    if scrubbed and len(links) > 1 and any(item != links[0] for item in links[1:]):
        raise RuntimeError('Scrubbed proof cannot scrub changed submodule commits')
    # Read names from the admitted tree, not the reference checkout's .gitmodules.
    config = git(context, 'config', '--null', '--blob', snapshots[0] + ':.gitmodules',
                 '--get-regexp', r'^submodule\..*\.path$', git_dir=source).stdout
    names = {os.fsdecode(value): key.decode()[10:-5]
             for key, value in (entry.split(b'\n', 1) for entry in config.split(b'\0') if entry)}
    for path, commit in links[0].items():
        worktree = (repo / path).resolve()
        name = names[path]
        target = destination / 'modules' / name
        if not inside(worktree, repo.resolve()) or worktree == repo.resolve() or not inside(
                target.resolve(), (destination / 'modules').resolve()):
            raise RuntimeError('Blind trial submodule path escapes its repository')
        entry = worktree / '.git'
        if entry.is_symlink():
            raise RuntimeError('Blind trial submodule Git entry must not be a symlink')
        module_source = (Path(git(worktree, 'rev-parse', '--absolute-git-dir').stdout.decode().strip())
                         if entry.exists() else source / 'modules' / name)
        if not entry.is_dir() and not inside(module_source.resolve(), Path(state['originalDirectory']).resolve()):
            raise RuntimeError('Blind trial submodule Git directory is outside the retained metadata')
        # Never clone an unprepared module: that would import reference history.
        module_snapshots = list(dict.fromkeys(item[path] for item in links))
        for sha in module_snapshots:
            if git(context, 'cat-file', '-e', sha + '^{commit}',
                   git_dir=module_source, check=False).returncode:
                raise RuntimeError('Blind trial submodule %s is missing admitted commit %s '
                                   'from its local cache; populate that module cache before isolation'
                                   % (worktree.relative_to(Path(state['repo']).resolve()), sha))
        git(context, 'init', '-q', '--bare', '--template=',
            '--object-format=' + ('sha256' if len(commit) == 64 else 'sha1'), str(target))
        objects = capsule / 'module.objects'
        objects.write_bytes(git(context, 'rev-list', '--objects', '--no-object-names', '--no-walk',
                                *module_snapshots, git_dir=module_source).stdout)
        # pack-objects needs the source module's object store, not the superproject's.
        pack_into(context, target, [], objects, git_dir=module_source)
        objects.unlink()
        for key, value in [('core.bare', 'false'), ('core.worktree', str(worktree)),
                           ('protocol.allow', 'never')]:
            git(context, 'config', key, value, git_dir=target)
        copy_local_commit_settings(context, module_source, target)
        (target / 'shallow').write_text('\n'.join(sorted(module_snapshots)) + '\n')
        (target / 'HEAD').write_text(commit + '\n')
        if (module_source / 'index').exists():
            shutil.copyfile(module_source / 'index', target / 'index')
        state.setdefault('submodules', []).append({
            'worktree': str(worktree), 'originalDirectory': str(module_source), 'directory': str(target.relative_to(capsule / 'prepared.git')),
            'commit': commit, 'gitfile': entry.read_bytes().hex() if entry.is_file() else None,
            'embedded': str(capsule / ('module-entry-' + str(len(state['submodules']))))
                        if entry.is_dir() else None})
        prepare_submodules(worktree, module_source, target, module_snapshots, state, capsule)


def connect_submodules(repo, state):
    for module in state.get('submodules', []):
        worktree = Path(module['worktree'])
        worktree.mkdir(parents=True, exist_ok=True)
        entry = worktree / '.git'
        if module['embedded']:
            entry.rename(module['embedded'])
        directory = repo / '.git' / module['directory']
        entry.write_text('gitdir: ' + os.path.relpath(directory, worktree) + '\n')
        # Use only the copied index to remove reference-only tracked files.
        git(worktree, 'read-tree', '--reset', '-u', module['commit'])


def preserve_submodule_candidates(repo, capsule, state, candidate):
    # Git does not traverse gitlinks when packing the superproject. Walk every
    # retained candidate revision explicitly, including earlier recorded gitlinks.
    histories = {str(repo.resolve()): (candidate, [])}
    originals = {str(repo.resolve()): (Path(state['originalDirectory']), Path('.'))}
    trial = hashlib.sha256((state['runId'] + ':' + str(state['slotEpoch'])).encode()).hexdigest()
    for module in state.get('submodules', []):
        worktree = Path(module['worktree'])
        parent = max((Path(p) for p in histories if inside(worktree, Path(p))
                      and worktree != Path(p)), key=lambda p: len(p.parts))
        parent_source, parent_roots = histories[str(parent)]
        roots = set()
        for revision in git(repo, 'rev-list', '--all', 'HEAD', *parent_roots,
                            git_dir=parent_source).stdout.decode().splitlines():
            sha = gitlinks(repo, revision, git_dir=parent_source).get(str(worktree.relative_to(parent)))
            if sha:
                roots.add(sha)
        source = candidate / module['directory']
        roots.update(git(repo, 'for-each-ref', '--format=%(objectname)',
                         git_dir=source).stdout.decode().splitlines())
        roots.add(git(repo, 'rev-parse', 'HEAD', git_dir=source).stdout.decode().strip())
        histories[str(worktree)] = (source, sorted(roots))
        # Older journals omit originalDirectory, and deinitialized modules also
        # have no gitfile. Their recorded directory uses module names, not paths
        # in the worktree, and is relative to the retained root Git directory.
        original_path = module.get('originalDirectory')
        if original_path is not None:
            destination = Path(original_path)
        elif module['embedded']:
            destination = worktree / '.git'
        elif module['gitfile'] is not None:
            destination = (worktree / bytes.fromhex(module['gitfile']).decode().strip()[8:]).resolve()
        else:
            parent_directory, parent_relative = originals[str(parent)]
            destination = parent_directory / Path(module['directory']).relative_to(parent_relative)
        originals[str(worktree)] = (destination, Path(module['directory']))
        admitted = set((source / 'shallow').read_text().split())
        exported = sorted(roots - admitted)
        # Resolve original stores across both root-entry renames and embedded
        # module-entry moves.
        if module['embedded'] and Path(module['embedded']).exists():
            destination = Path(module['embedded'])
        elif state['originalIsDirectory'] and (capsule / 'original.entry').exists():
            original_root = Path(state['originalDirectory'])
            if inside(destination, original_root):
                destination = capsule / 'original.entry' / destination.relative_to(original_root)
        staged = (source / 'index').exists() and git(
            worktree, 'diff-index', '--cached', '--quiet', 'HEAD', git_dir=source, check=False).returncode
        if not exported and not staged:
            continue
        if not (destination / 'objects').is_dir():
            raise RuntimeError('Cannot locate original submodule store for %s; '
                               'restore the cached store at %s and retry restoration. '
                               'Candidate store retained at %s'
                               % (worktree.relative_to(repo.resolve()), destination, source))
        if staged:
            # The module's index, and blobs staged only there, return with its store.
            preserve_staged_blobs(worktree, capsule, destination, git_dir=source)
            restore_module_index(worktree, source, destination, module['commit'])
        if not exported:
            continue
        objects = capsule / 'module-candidate.objects'
        objects.write_text('\n'.join(exported) + '\n')
        pack_into(repo, destination, ['--revs'], objects, git_dir=source)
        for sha in exported:
            # Suppress even an operator's logAllRefUpdates=always preference.
            # Only object packs and these refs may be added to original stores.
            git(repo, '-c', 'core.logAllRefUpdates=false', 'update-ref',
                'refs/farmslot/candidate/' + trial + '/' + sha, sha, git_dir=destination)
        objects.unlink()


def restore_module_index(worktree, source, destination, base):
    # The original module may sit past the trial's base, for example at a hidden
    # reference commit. Its HEAD stays, so only the worker's staged delta moves.
    head = git(worktree, 'rev-parse', 'HEAD', git_dir=source).stdout.decode().strip()
    if head == git(worktree, 'rev-parse', 'HEAD', git_dir=destination).stdout.decode().strip():
        shutil.copyfile(source / 'index', destination / 'index')
        return
    entries = []
    names = []
    staged = tree_changes(worktree, source, 'diff-index', '--cached', 'HEAD')
    for name, (mode, sha, status) in staged.items():
        if status == 'U':
            raise RuntimeError('Cannot carry an unmerged index entry in %s onto its original module; '
                               'candidate store retained at %s' % (worktree, source))
        # Mode 000000 removes an entry the worker deleted from the index.
        entries.append('%s %s\t%s' % (mode, sha, name))
        names.append(name)
    # A whole staged blob would also revert the original commit's own change to that
    # path. Hold only for that: the original side moved a staged path away from the
    # trial base to something other than the worker's HEAD entry. A worker's own
    # commits then a staged edit carry over. Nothing is written to the original index yet.
    original = tree_changes(worktree, destination, 'diff-tree', base, 'HEAD') if names else {}
    worker = tree_changes(worktree, source, 'diff-tree', base, 'HEAD') if original else {}
    # --index-info replaces a file with a directory and back, evicting entries the original
    # commit added or changed under or above a staged path. Any such overlap holds too; a
    # path the original commit deleted has no entry to evict.
    surviving = {name for name, (_, _, status) in original.items() if status != 'D'}
    ancestors = {parent for path in surviving for parent in parent_paths(path)}
    if any((name in original and worker.get(name, (None, None))[:2] != original[name][:2])
           or name in ancestors
           or any(parent in surviving for parent in parent_paths(name))
           for name in names):
        raise RuntimeError('The original commit of %s also changes staged paths; '
                           'reconcile them by hand. Candidate store retained at %s' % (worktree, source))
    git(worktree, 'update-index', '-z', '--index-info', git_dir=destination,
        input=''.join(entry + '\0' for entry in entries).encode(errors='surrogateescape'))


def parent_paths(name):
    # 'a/b/c' -> 'a', 'a/b'
    parts = name.split('/')
    return ['/'.join(parts[:index]) for index in range(1, len(parts))]


def tree_changes(worktree, git_dir, command, *revisions):
    # Paths one diff command reports changed, with their new mode, object and status.
    # The command line stays fixed however many paths changed.
    fields = git(worktree, command, '-r', '--no-renames', '-z', *revisions,
                 git_dir=git_dir).stdout.decode(errors='surrogateescape').split('\0')
    changes = {}
    for meta, name in zip(fields[0::2], fields[1::2]):
        _, mode, _, sha, status = meta[1:].split(' ')
        changes[name] = (mode, sha, status)
    return changes


def restore_submodule_entries(state):
    for module in reversed(state.get('submodules', [])):
        entry = Path(module['worktree']) / '.git'
        if module['embedded']:
            original = Path(module['embedded'])
            if original.exists():
                entry.unlink(missing_ok=True)
                original.rename(entry)
        elif module['gitfile'] is not None:
            entry.write_bytes(bytes.fromhex(module['gitfile']))
        else:
            entry.unlink(missing_ok=True)


def ignored_moves(repo, keep, roots=None, whole=()):
    # Select ignored leftovers in the checkout and its initialized submodules.
    # Normal-slot parking limits selection to its declared cleanup roots.
    # Kept caches and this run's own files stay, at any depth: an ignored directory
    # that holds one is entered and only its other entries move.
    def kept(rel):
        return any(fnmatch.fnmatchcase(rel, p) or fnmatch.fnmatchcase(rel, '*/' + p) for p in keep)
    def holds_kept(rel):
        if any(p.startswith(rel + '/') for p in keep):
            return True
        for directory, names, files in os.walk(repo / rel):
            base = os.path.relpath(directory, repo)
            if any(kept(base + '/' + name) for name in names + files):
                return True
        return False
    moves = []
    seen, kept_seen = set(), set()
    def visit(rel):
        # Git lists a self-ignoring directory and each entry in it: an entry under an
        # ignored path already moved or kept is settled by that path. A tracked
        # folder that matches a keep pattern (a source dir named build) keeps nothing.
        parts = rel.split('/')
        ancestors = ['/'.join(parts[:index]) for index in range(1, len(parts))]
        if rel in seen or any(a in moves or a in kept_seen for a in ancestors):
            return
        seen.add(rel)
        if kept(rel):
            kept_seen.add(rel)
            return
        entry = repo / rel
        if roots is not None and not any(rel == root or rel.startswith(root + '/') for root in roots):
            if entry.is_dir() and not entry.is_symlink() and any(root.startswith(rel + '/') for root in roots):
                for child in sorted(entry.iterdir()):
                    visit(rel + '/' + child.name)
            return
        if entry.is_dir() and not entry.is_symlink() and holds_kept(rel):
            for child in sorted(entry.iterdir()):
                visit(rel + '/' + child.name)
        else:
            moves.append(rel)
    def scan(root, prefix):
        listed = git(root, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory').stdout
        for name in listed.split(b'\0'):
            if name:
                visit(prefix + os.fsdecode(name).rstrip('/'))
        for path in gitlinks(root, 'HEAD'):
            if (root / path / '.git').exists():
                scan(root / path, prefix + path + '/')
    scan(repo, '')
    if whole:
        # The trial deletes these before its worker starts, so kept entries in them move too.
        inside_whole = lambda rel: any(rel == root or rel.startswith(root + '/') for root in whole)
        moves = [move for move in moves if not inside_whole(move)]
        moves += [move for move in ignored_moves(repo, [], whole)
                  if not any(move.startswith(other + '/') for other in moves)]
    return moves


def park_ignored(spec):
    # Normal-slot replays keep Git untouched. Prior task/runtime/artifact inputs
    # leave the checkout permanently; no capsule or restoration is involved.
    repo = Path(spec['repo']).resolve()
    parking = repo.parent / spec['priorWorkDirectory'] / spec['slotId'] / spec['runId'] / str(time.time_ns())
    moved = ignored_moves(repo, spec.get('keepIgnored', []), spec['cleanupRoots'])
    for rel in moved:
        target = parking / rel
        if target.exists() or target.is_symlink():
            raise RuntimeError('Prior eval workspace parking path already exists: ' + rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        (repo / rel).rename(target)
    return {'status': 'parked-ignored', 'runId': spec['runId'], 'parkingPath': str(parking), 'moved': moved}


def park_reinstalled(spec):
    # Moves files a prepare hook put back where isolation had parked the slot's own. Restore takes
    # the same lock, so a late dispatch never moves what a restore just returned.
    capsule = Path(spec['capsule'])
    with open(capsule.parent / (capsule.name + '.lock'), 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads((capsule / 'state.json').read_text())
        if state['phase'] != 'isolated' or any(state.get(key) != spec.get(key) for key in ('runId', 'repo', 'slotId', 'slotEpoch')):
            raise RuntimeError('Blind trial checkout is no longer isolated for this run')
        # Only roots isolation parked whole: elsewhere the files are the slot's originals.
        parked = state.get('parkWhole') or []
        return park_ignored({**spec, 'cleanupRoots': [root for root in spec['cleanupRoots'] if root in parked]})


def move_back(source, destination, aside):
    # Never delete: a path the trial created where an original returns is set aside in the capsule.
    if not os.path.lexists(destination):
        destination.parent.mkdir(parents=True, exist_ok=True)
        source.rename(destination)
    elif (source.is_dir() and not source.is_symlink()
          and destination.is_dir() and not destination.is_symlink()):
        for child in sorted(source.iterdir()):
            move_back(child, destination / child.name, aside / child.name)
        source.rmdir()
    else:
        aside.parent.mkdir(parents=True, exist_ok=True)
        destination.rename(aside)
        source.rename(destination)


def restore_ignored(repo, capsule, state):
    for rel in state.get('ignoredMoved', []):
        source = capsule / 'original-ignored' / rel
        if os.path.lexists(source):
            move_back(source, repo / rel, capsule / 'trial-ignored' / rel)


# A partial clone fetches each missing object on demand, one request per object:
# a Mobile base exceeded the isolate budget that way. Fetch them in one batch first,
# within one deadline for every snapshot, well inside the gateway's 900 s isolate budget.
PREFETCH_TIMEOUT_S = 600


def snapshot_missing(repo, snapshots):
    listed = git(repo, 'rev-list', '--objects', '--no-object-names', '--no-walk', '--missing=print', *snapshots)
    return {line[1:] for line in listed.stdout.split(b'\n') if line.startswith(b'?')}


def prefetch_partial_clone(repo, snapshots):
    """Fetch every object the snapshots lack while the slot still has its remote.

    By object id, not through a checkout: a sparse checkout skips paths the trial still needs.
    """
    missing = snapshot_missing(repo, snapshots)
    if not missing:
        return
    configured = git(repo, 'config', '--type=bool', '--get-regexp', r'^remote\..*\.promisor$', check=False).stdout.decode()
    remotes = [line[len('remote.'):-len('.promisor true')] for line in configured.splitlines() if line.endswith(' true')]
    deadline = time.monotonic() + PREFETCH_TIMEOUT_S
    for remote in remotes:
        # Repeats only while a fetch makes progress: a fetched tree can name further missing objects.
        while missing:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                # The command Git runs for its own on-demand fetches, once for all objects.
                subprocess.run(GIT + ['-C', str(repo), '-c', 'fetch.negotiationAlgorithm=noop', 'fetch', remote,
                                      '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no',
                                      '--filter=blob:none', '--stdin'],
                               input=b'\n'.join(sorted(missing)) + b'\n', capture_output=True, check=True,
                               timeout=remaining)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                break  # Another promisor remote may have them; otherwise refused below.
            still = snapshot_missing(repo, snapshots)
            if still == missing:
                break
            missing = still
    if missing:
        raise RuntimeError('Blind trial base objects are missing from this partial clone and could not be '
                           'fetched; fetch the base on the slot and retry')


# A concurrent Git command (status polling, a background refresh) can hold index.lock
# briefly. Moving .git while it exists strands the lock in the capsule and breaks the swap.
INDEX_LOCK_WAIT_S = 5.0


def wait_for_index_lock(git_dir):
    lock = Path(git_dir) / 'index.lock'
    deadline = time.monotonic() + float(os.environ.get('FARMSLOT_BLIND_GIT_LOCK_WAIT_SECS', INDEX_LOCK_WAIT_S))
    if lock.exists():
        sys.stderr.write(f'Waiting for blind trial repository index.lock: {lock}\n')
        sys.stderr.flush()
    while lock.exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    return lock if lock.exists() else None


def isolate(spec):
    # One isolation per capsule at a time: a timed-out caller can leave one running.
    capsule = Path(spec['capsule'])
    capsule.parent.mkdir(parents=True, exist_ok=True)
    with open(capsule.parent / (capsule.name + '.lock'), 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('Blind trial isolation is already running for this capsule') from None
        return isolate_locked(spec)


def isolate_locked(spec):
    repo, capsule = Path(spec['repo']), Path(spec['capsule'])
    journal = capsule / 'state.json'
    if journal.exists():
        state = json.loads(journal.read_text())
        if any(state.get(key) != spec.get(key) for key in ['runId', 'repo', 'baseSha', 'branch', 'slotId', 'slotEpoch', 'referenceCommits', 'proof']):
            raise RuntimeError('Blind trial capsule belongs to another execution')
        if state['phase'] in ('preparing', 'restored'):
            # An interrupted isolate left the swap half done, or its capsule was restored:
            # finish the restoration, keep that capsule aside and isolate afresh.
            restore_locked(spec)
            repo = Path(spec['repo'])
            branch = 'refs/heads/' + spec['branch']
            scrubbed = scrubbed_proof(spec)
            original_base = scrubbed['headSha'] if scrubbed else spec['baseSha']
            kept = git(repo, 'rev-parse', '--verify', '--quiet', branch, check=False).stdout.decode().strip()
            if kept and kept != original_base:
                raise RuntimeError('Blind trial branch %s holds candidate commits from an earlier attempt; '
                                   'keep or release them before retrying this trial' % spec['branch'])
            if kept:
                # Restoration left the unchanged trial branch checked out: drop only that ref.
                git(repo, 'checkout', '-q', '--detach', original_base)
                git(repo, 'update-ref', '-d', branch, original_base)
            aside = capsule.with_name(capsule.name + '.interrupted-' + os.urandom(4).hex())
            capsule.rename(aside)
            # Restored: no store there is referenced any more. Keep its journal and receipts,
            # any ignored files (originals or the trial's set-aside ones) and the stale-stat
            # originals proof isolation replaced: never delete those.
            for entry in aside.iterdir():
                if entry.suffix != '.json' and entry.name not in ('original-ignored', 'trial-ignored', 'stale-originals'):
                    shutil.rmtree(entry) if entry.is_dir() and not entry.is_symlink() else entry.unlink()
            return isolate_locked(spec)
        if state['phase'] != 'isolated':
            raise RuntimeError('Blind trial capsule requires restoration before preparation')
        source = capsule / 'original.entry' if state['originalIsDirectory'] else Path(state['originalDirectory'])
        copy_local_commit_settings(repo, source, repo / '.git')
        return verify(spec, worker_boundary=False)
    if not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', spec['baseSha']):
        raise RuntimeError('Blind trial requires a full base commit')
    scrubbed = scrubbed_proof(spec)
    git(repo, 'check-ref-format', '--branch', spec['branch'])
    if scrubbed:
        if spec['baseSha'] != scrubbed['scrubbedHeadSha']:
            raise RuntimeError('Blind trial baseSha does not match scrubbed proof head')
        for key in ('baseSha', 'headSha', 'treeSha', 'baseTreeSha', 'scrubbedBaseSha', 'scrubbedHeadSha'):
            if not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', scrubbed[key]):
                raise RuntimeError('Scrubbed proof %s must be a full Git hash' % key)
        real_head, real_base = scrubbed['headSha'], scrubbed['baseSha']
        git(repo, 'cat-file', '-e', real_head + '^{commit}')
        git(repo, 'cat-file', '-e', real_base + '^{commit}')
        if git(repo, 'rev-parse', '--verify', '--quiet', real_base + '^{tree}', check=False).stdout.decode().strip() != scrubbed['baseTreeSha']:
            raise RuntimeError('Proof base commit tree does not match admitted baseTreeSha')
        if git(repo, 'rev-parse', '--verify', '--quiet', real_head + '^{tree}', check=False).stdout.decode().strip() != scrubbed['treeSha']:
            raise RuntimeError('Proof implementation commit tree does not match admitted treeSha')
    else:
        git(repo, 'cat-file', '-e', spec['baseSha'] + '^{commit}')
    require_clean_submodules(repo, repo)
    if git(repo, 'status', '--porcelain', '--untracked-files=all',
           '--ignore-submodules=none').stdout.strip():
        raise RuntimeError('Blind trial requires a clean checkout before isolation')
    # Status and read-tree both trust these flags: refuse before anything can overwrite them.
    flagged = flagged_entries(repo) if spec.get('proof') else []
    if flagged:
        raise RuntimeError('Proof blind trial cannot isolate skip-worktree or assume-unchanged entries: '
                           + ', '.join(p[:200] for p in flagged[:5]) + (', ...' if len(flagged) > 5 else ''))
    if git(repo, 'show-ref', '--verify', '--quiet', 'refs/heads/' + spec['branch'], check=False).returncode == 0:
        raise RuntimeError('Blind trial branch already exists')
    for commit in spec['referenceCommits']:
        if not spec.get('proof') and (commit == spec['baseSha'] or git(repo, 'merge-base', '--is-ancestor', commit,
                                           spec['baseSha'], check=False).returncode == 0):
            raise RuntimeError('Blind trial base contains the reference answer')
    prefetch_targets = ([scrubbed['headSha'], scrubbed['baseSha']] if scrubbed
                        else [spec['baseSha']] + ([spec['proof']['baseSha']] if spec.get('proof') else []))
    # The original HEAD too: a rollback or restore checks it out again, perhaps offline.
    prefetch_targets.append(git(repo, 'rev-parse', 'HEAD').stdout.decode().strip())
    prefetch_partial_clone(repo, list(dict.fromkeys(prefetch_targets)))
    capsule.mkdir(parents=True, mode=0o700)
    prepared, original = capsule / 'prepared.git', capsule / 'original.entry'
    original_directory = Path(git(repo, 'rev-parse', '--absolute-git-dir').stdout.decode().strip())
    state = {**spec, 'phase': 'preparing',
             'originalDirectory': str(original_directory),
             'originalHead': git(repo, 'rev-parse', 'HEAD').stdout.decode().strip(),
             'originalIsDirectory': (repo / '.git').is_dir(),
             'ignoredMoved': ignored_moves(repo, spec.get('keepIgnored', []),
                                          whole=spec.get('parkWhole', []))}
    save(journal, state)
    try:
        # Every step after the journal rolls back: ignored originals never strand in the capsule.
        for rel in state['ignoredMoved']:
            target = capsule / 'original-ignored' / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            (repo / rel).rename(target)
        git(repo, 'init', '-q', '--bare', '--template=', '--object-format=' + ('sha256' if len(spec['baseSha']) == 64 else 'sha1'), str(prepared))
        objects = capsule / 'base.objects'
        if scrubbed:
            trees = list(dict.fromkeys([scrubbed['baseTreeSha'], scrubbed['treeSha']]))
            objects.write_bytes(git(repo, 'rev-list', '--objects', '--no-object-names', *trees).stdout)
        else:
            objects.write_bytes(git(repo, 'rev-list', '--objects', '--no-object-names', '--no-walk',
                                    spec['baseSha'], *([spec['proof']['baseSha']] if spec.get('proof') else [])).stdout)
        pack_into(repo, prepared, [], objects)
        git(repo, 'config', 'core.bare', 'false', git_dir=prepared)
        git(repo, 'config', 'core.worktree', str(repo), git_dir=prepared)
        git(repo, 'config', 'protocol.allow', 'never', git_dir=prepared)
        git(repo, 'config', 'farmslot.blindRun', spec['runId'], git_dir=prepared)
        copy_local_commit_settings(repo, original_directory, prepared)
        if scrubbed:
            commit_env = {
                **os.environ,
                'GIT_AUTHOR_NAME': SCRUBBED_IDENTITY_NAME,
                'GIT_AUTHOR_EMAIL': SCRUBBED_IDENTITY_EMAIL,
                'GIT_AUTHOR_DATE': SCRUBBED_IDENTITY_DATE,
                'GIT_COMMITTER_NAME': SCRUBBED_IDENTITY_NAME,
                'GIT_COMMITTER_EMAIL': SCRUBBED_IDENTITY_EMAIL,
                'GIT_COMMITTER_DATE': SCRUBBED_IDENTITY_DATE,
            }
            built_base = git(repo, '-c', 'commit.gpgsign=false', '-c', 'i18n.commitEncoding=UTF-8',
                             'commit-tree', scrubbed['baseTreeSha'],
                             '-m', SCRUBBED_BASE_MESSAGE, git_dir=prepared, env=commit_env).stdout.decode().strip()
            if built_base != scrubbed['scrubbedBaseSha']:
                raise RuntimeError('Scrubbed proof base commit %s does not match expected %s'
                                   % (built_base, scrubbed['scrubbedBaseSha']))
            built_head = git(repo, '-c', 'commit.gpgsign=false', '-c', 'i18n.commitEncoding=UTF-8',
                             'commit-tree', scrubbed['treeSha'],
                             '-p', built_base, '-m', SCRUBBED_HEAD_MESSAGE, git_dir=prepared,
                             env=commit_env).stdout.decode().strip()
            if built_head != scrubbed['scrubbedHeadSha']:
                raise RuntimeError('Scrubbed proof head commit %s does not match expected %s'
                                   % (built_head, scrubbed['scrubbedHeadSha']))
            snapshots = sorted({built_base, built_head})
            head_commit = built_head
            submodule_snapshots = [scrubbed['treeSha'], scrubbed['baseTreeSha']]
            original_read_tree = scrubbed['headSha']
        else:
            snapshots = sorted({spec['baseSha']} | ({spec['proof']['baseSha']} if spec.get('proof') else set()))
            head_commit = spec['baseSha']
            submodule_snapshots = [spec['baseSha']] + ([spec['proof']['baseSha']] if spec.get('proof') else [])
            original_read_tree = spec['baseSha']
        (prepared / 'shallow').write_text('\n'.join(snapshots) + '\n')
        git(repo, 'update-ref', 'refs/heads/' + spec['branch'], head_commit, git_dir=prepared)
        # Project checks diff against origin/main (git merge-base origin/main HEAD). Point it at the
        # verified base: a local tracking ref only, with no remote URL and no reference history.
        git(repo, 'update-ref', 'refs/remotes/origin/main', head_commit, git_dir=prepared)
        git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/' + spec['branch'], git_dir=prepared)
        git(repo, 'read-tree', head_commit, git_dir=prepared)
        prepare_submodules(repo, original_directory, prepared, submodule_snapshots, state, capsule,
                           scrubbed=bool(scrubbed))
        save(journal, state)
        # Never delete a held lock: its owner may be a live Git process. Fail before moving .git.
        held = wait_for_index_lock(original_directory)
        if held:
            raise RuntimeError(f'Blind trial repository index.lock remained held before isolation: {held}')
        (repo / '.git').rename(original)
        source = original if state['originalIsDirectory'] else original_directory
        # The original index knows which later tracked files must disappear.
        git(repo, 'read-tree', '--reset', '-u', original_read_tree, git_dir=source)
        prepared.rename(repo / '.git')
        connect_submodules(repo, state)
        if git(repo, 'config', '--type=bool', '--get', 'core.sparseCheckout', git_dir=source,
               check=False).stdout.strip() == b'true':
            # The slot's sparse rules left these out; the trial's index would show them as deleted.
            absent = git(repo, 'ls-files', '--deleted', '-z').stdout
            git(repo, 'checkout-index', '-z', '--stdin', input=absent)
        if spec.get('proof'):
            # Proof verification compares bytes, so the isolated tree must hold the proof's own bytes.
            state['staleStatEntries'] = checkout_stale_entries(repo, capsule)
        result = verify(spec, worker_boundary=False)
        state['phase'] = 'isolated'
        save(journal, state)
        return result
    except BaseException:
        if original.exists():
            if (repo / '.git').exists():
                (repo / '.git').rename(capsule / 'failed.git')
            original.rename(repo / '.git')
            restore_submodule_entries(state)
            # Result ignored: if still held, reset --hard reports Git's own File exists error.
            wait_for_index_lock(original_directory)
            git(repo, 'reset', '--hard', state['originalHead'])
        restore_ignored(repo, capsule, state)
        state['phase'] = 'restored'
        save(journal, state)
        raise


def preserve_parked_work(repo, capsule, source, destination):
    prefixes = ['refs/farmslot/parked/', 'refs/farmslot/parked-meta/']
    def refs(directory):
        return dict(line.split() for line in git(
            repo, 'for-each-ref', '--format=%(refname) %(objectname)', *prefixes,
            git_dir=directory).stdout.decode().splitlines())
    parked = refs(source)
    if not parked:
        return
    existing = refs(destination)
    updates = []
    for ref, sha in parked.items():
        if ref in existing:
            if existing[ref] != sha:
                raise RuntimeError('Blind trial parked ref conflicts with original: ' + ref)
            updates.append('verify ' + ref + ' ' + sha)
        else:
            updates.append('create ' + ref + ' ' + sha)
    objects = capsule / 'parked.objects'
    objects.write_text('\n'.join(parked.values()) + '\n')
    # The capsule stops traversal at its shallow base; the original already has
    # that base's full history. Export a self-contained pack, never a thin pack.
    pack_into(repo, destination, ['--revs'], objects, git_dir=source)
    # Create atomically, verifying matching refs on retries rather than moving
    # any existing ref. A concurrent conflicting writer also fails closed.
    git(repo, '-c', 'core.logAllRefUpdates=false', 'update-ref', '--no-deref', '--stdin',
        git_dir=destination,
        input=('start\n' + '\n'.join(updates) + '\nprepare\ncommit\n').encode())
    objects.unlink()


def missing_objects(repo, objects, git_dir):
    # A partial-clone original must answer from its own store, never its promisor.
    checked = git(repo, 'cat-file', '--batch-check=%(objectname) %(objecttype)', git_dir=git_dir,
                  input=''.join(sha + '\n' for sha in sorted(objects)).encode(),
                  env={**os.environ, 'GIT_NO_LAZY_FETCH': '1'}).stdout.decode()
    return {line.split(' ')[0] for line in checked.splitlines() if line.endswith(' missing')}


def preserve_staged_blobs(repo, capsule, destination, git_dir=None):
    # The candidate index moves back with the original Git, but a blob staged and
    # then edited again lives only in the isolated store that restore deletes.
    listed = git(repo, 'ls-files', '--stage', '-z', git_dir=git_dir).stdout.decode(errors='surrogateescape')
    blobs = {entry.split(' ')[1] for entry in listed.split('\0')
             if entry and not entry.startswith('160000 ')}
    # Only blobs the original lacks travel; intent-to-add entries name the
    # empty blob without storing it, so the isolated store lacks them too.
    exported = sorted(missing_objects(repo, blobs, destination)
                      - missing_objects(repo, blobs, git_dir or repo / '.git'))
    if not exported:
        return
    objects = capsule / 'staged.objects'
    objects.write_text('\n'.join(exported) + '\n')
    pack_into(repo, destination, [], objects, git_dir=git_dir)


# Names the trial whose restore moved the original Git back but has not finished: submodule
# links, the staged index and the journal still follow. It sits in that Git directory, so the
# slot reads as isolated until the restore completes and the next replay can finish it.
RESTORE_MARKER = 'farmslot-blind-restore'


def swap_marker(spec):
    # Slot-owned, outside the checkout: it names the restore while neither Git directory is
    # in place, and never reads as checkout dirt. Readers derive the same path from the slot.
    return Path(spec['repo']).resolve().parent / '.farmslot-blind-evals' / spec['slotId'] / 'restore-marker'


def publish_marker(path, run_id):
    # Write then rename: an interrupted write never leaves a partial marker in place.
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.pending')
    temporary.write_text(run_id)
    temporary.replace(path)


def hold_restore(git_dir, run_id):
    publish_marker(git_dir / RESTORE_MARKER, run_id)


def clear_restore(repo, spec):
    for marker in [Path(git(repo, 'rev-parse', '--absolute-git-dir').stdout.decode().strip()) / RESTORE_MARKER,
                   swap_marker(spec)]:
        if marker.exists() and marker.read_text() == spec['runId']:
            marker.unlink()


def swap_in_original(repo, original, away, spec):
    # Between the two renames the checkout has no Git directory to hold a marker, so the
    # slot's metadata names the restore until the journal says restored.
    publish_marker(swap_marker(spec), spec['runId'])
    if (repo / '.git').exists():
        (repo / '.git').rename(away)
    original.rename(repo / '.git')


def restore(spec):
    # Terminal cleanup and an operator release may restore the same capsule.
    # Share isolation's lock before reading the journal or moving Git metadata.
    capsule = Path(spec['capsule'])
    capsule.parent.mkdir(parents=True, exist_ok=True)
    with open(capsule.parent / (capsule.name + '.lock'), 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        receipt = restore_locked(spec)
        if spec.get('dropTrialBranch') and receipt['status'] == 'restored':
            journal = Path(spec['capsule']) / 'state.json'
            state = json.loads(journal.read_text())
            # Once, recorded first: a later restore must not touch a branch somebody made since.
            if not state.get('trialBranchSettled'):
                save(journal, {**state, 'trialBranchSettled': True})
                try:
                    drop_trial_branch(Path(spec['repo']), spec)
                except Exception:
                    save(journal, state)  # Still there: the next restore tries again.
                    raise
        return receipt


def drop_trial_branch(repo, spec):
    # The trial failed before its worker got a prompt. Its branch exists only because restore
    # recreated it, so it goes, unless it holds anything past the trial base.
    branch = 'refs/heads/' + spec['branch']
    tip = git(repo, 'rev-parse', '--verify', '--quiet', branch, check=False).stdout.decode().strip()
    if tip != spec['baseSha']:
        return
    current = git(repo, 'symbolic-ref', '--quiet', 'HEAD', check=False).stdout.decode().strip() == branch
    worktrees = git(repo, 'worktree', 'list', '--porcelain').stdout.decode(errors='replace').splitlines()
    if worktrees.count('branch ' + branch) > current:
        return  # Another worktree is on it.
    if current:
        # Same commit: the index and worktree stay as they are for the idle return to inspect.
        git(repo, 'update-ref', '--no-deref', 'HEAD', tip)
    git(repo, 'update-ref', '-d', branch, tip)


def allocate_backup_dest(dirty_dir, bucket, rel, retry_state):
    parts = Path(rel).parts
    if not parts or Path(rel).is_absolute() or any(p in ('', '.', '..') for p in parts):
        raise RuntimeError(f'Blind trial backup path is invalid: {rel}')

    def try_under(root):
        if os.path.lexists(root):
            if root.is_symlink() or not root.is_dir():
                return None
        else:
            root.mkdir()
        cur = root
        for part in parts[:-1]:
            cur = cur / part
            if os.path.lexists(cur):
                if cur.is_symlink() or not cur.is_dir():
                    return None
            else:
                cur.mkdir()
        dst = cur / parts[-1]
        if os.path.lexists(dst):
            return None
        return dst

    dst = try_under(dirty_dir / bucket)
    if dst is not None:
        return dst
    while True:
        if retry_state['dir'] is not None:
            dst = try_under(retry_state['dir'] / bucket)
            if dst is not None:
                return dst
        idx = retry_state['idx'] + 1
        while True:
            candidate = dirty_dir / f'retry-{idx}'
            try:
                candidate.mkdir()
                retry_state['idx'] = idx
                retry_state['dir'] = candidate
                break
            except FileExistsError:
                idx += 1


def copy_backup_atomic(src, dst):
    if src.is_symlink():
        os.symlink(os.readlink(src), dst)
        return
    fd, tmp_name = tempfile.mkstemp(prefix=f'.{dst.name}.tmp.', dir=str(dst.parent))
    os.close(fd)
    tmp = Path(tmp_name)
    try:
        shutil.copy2(src, tmp, follow_symlinks=False)
        os.replace(tmp, dst)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def restore_locked(spec):
    repo, capsule = Path(spec['repo']), Path(spec['capsule'])
    journal = capsule / 'state.json'
    if not journal.exists():
        if git(repo, 'config', '--get', 'farmslot.blindRun', check=False).stdout.strip():
            raise RuntimeError('Blind trial restoration record is missing')
        return {'status': 'absent'}
    state = json.loads(journal.read_text())
    if any(state.get(key) != spec.get(key) for key in ['runId', 'repo', 'baseSha', 'branch', 'slotId', 'slotEpoch', 'referenceCommits', 'proof']):
        raise RuntimeError('Blind trial restoration owner does not match')
    if state['phase'] == 'restored':
        clear_restore(repo, spec)
        remove_worker_temp(capsule)
        return {'status': 'restored', 'runId': spec['runId']}
    original = capsule / 'original.entry'
    marker = swap_marker(spec)
    if marker.exists() and marker.read_text() != spec['runId']:
        raise RuntimeError('Blind trial interrupted restoration lost slot ownership')
    if original.exists() and (repo / '.git').exists():
        if git(repo, 'config', '--local', '--get', 'farmslot.blindRun', check=False).stdout.decode().strip() != spec['runId']:
            raise RuntimeError('Blind trial interrupted restoration lost Git ownership')
    if state['phase'] == 'preparing':
        if original.exists():
            hold_restore(original if state['originalIsDirectory'] else Path(state['originalDirectory']),
                         spec['runId'])
            restore_submodule_entries(state)
            swap_in_original(repo, original, capsule / 'interrupted.git', spec)
        if marker.exists():
            git(repo, 'reset', '--hard', state['originalHead'])
        elif git(repo, 'config', '--get', 'farmslot.blindRun', check=False).stdout.strip():
            raise RuntimeError('Blind trial interrupted preparation lost original Git metadata')
        restore_submodule_entries(state)
        restore_ignored(repo, capsule, state)
        state['phase'] = 'restored'
        save(journal, state)
        clear_restore(repo, spec)
        remove_worker_temp(capsule)
        return {'status': 'restored', 'runId': spec['runId']}
    retained = capsule / 'candidate.git'
    scrubbed = scrubbed_proof(spec)
    if scrubbed:
        # Never export synthetic scrubbed commits or trial refs into the original repository.
        if state['phase'] != 'restoring':
            if not original.exists():
                raise RuntimeError('Blind trial original Git metadata is missing')
            if not (repo / '.git').exists():
                raise RuntimeError('Blind trial restoration lost isolated Git metadata')
            head = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()
            staged_dirty = git(repo, 'diff', '--cached', '--quiet', 'HEAD', check=False).returncode != 0
            unstaged_dirty = git(repo, 'diff', '--quiet', check=False).returncode != 0
            original_git = original if state['originalIsDirectory'] else Path(state['originalDirectory'])
            original_tracked = {
                os.fsdecode(p) for p in git(
                    repo, 'ls-tree', '-r', '--name-only', '-z', state['originalHead'], git_dir=original_git,
                ).stdout.split(b'\0') if p
            }
            index_tracked = {
                os.fsdecode(p) for p in git(repo, 'ls-files', '-z').stdout.split(b'\0') if p
            }
            repo_resolved = repo.resolve()
            submodule_rels = {
                os.fsdecode(Path(m['worktree']).resolve().relative_to(repo_resolved))
                for m in state.get('submodules', [])
                if inside(Path(m['worktree']).resolve(), repo_resolved)
            }
            in_submodule_rel = lambda rel_path: any(
                rel_path == sub or rel_path.startswith(sub + '/') for sub in submodule_rels
            )
            dir_state = {}
            colliding = set()
            repo_fd = os.open(repo, os.O_RDONLY)
            try:
                for rel in sorted(original_tracked):
                    if in_submodule_rel(rel):
                        continue
                    blocked_by_ancestor = False
                    for parent in parent_paths(rel):
                        if in_submodule_rel(parent):
                            blocked_by_ancestor = True
                            break
                        cached = dir_state.get(parent)
                        if cached is True:
                            continue
                        if cached is False:
                            blocked_by_ancestor = True
                            break
                        try:
                            st = os.lstat(parent, dir_fd=repo_fd)
                        except (FileNotFoundError, NotADirectoryError):
                            dir_state[parent] = False
                            blocked_by_ancestor = True
                            break
                        if stat.S_ISDIR(st.st_mode):
                            dir_state[parent] = True
                        else:
                            dir_state[parent] = False
                            if parent not in index_tracked:
                                colliding.add(parent)
                            blocked_by_ancestor = True
                            break
                    if blocked_by_ancestor:
                        continue
                    try:
                        st = os.lstat(rel, dir_fd=repo_fd)
                    except (FileNotFoundError, NotADirectoryError):
                        continue
                    if stat.S_ISDIR(st.st_mode):
                        target = repo / rel
                        for root_dir, dir_names, file_names in os.walk(target, followlinks=False):
                            root_path = Path(root_dir)
                            kept_dirs = []
                            for name in sorted(dir_names):
                                child = root_path / name
                                child_rel = os.fsdecode(child.relative_to(repo))
                                if in_submodule_rel(child_rel):
                                    continue
                                if child.is_symlink():
                                    if child_rel not in index_tracked:
                                        colliding.add(child_rel)
                                else:
                                    kept_dirs.append(name)
                            dir_names[:] = kept_dirs
                            for name in sorted(file_names):
                                child_rel = os.fsdecode((root_path / name).relative_to(repo))
                                if not in_submodule_rel(child_rel) and child_rel not in index_tracked:
                                    colliding.add(child_rel)
                    elif rel not in index_tracked:
                        colliding.add(rel)
            finally:
                os.close(repo_fd)
            colliding_untracked = sorted(colliding)
            if head != scrubbed['scrubbedHeadSha'] or staged_dirty or unstaged_dirty or colliding_untracked:
                # Preserve unexpected worker edits/commits and colliding untracked files without polluting original .git.
                dirty_dir = capsule / 'proof-dirty-work'
                if os.path.lexists(dirty_dir):
                    if dirty_dir.is_symlink() or not dirty_dir.is_dir():
                        raise RuntimeError('Blind trial dirty-work backup directory is invalid')
                else:
                    dirty_dir.mkdir()
                for meta_name, meta_bytes in [
                    ('head.txt', (head + '\n').encode()),
                    ('worktree.diff', git(repo, 'diff', scrubbed['scrubbedHeadSha'], check=False).stdout),
                    ('staged.diff', git(repo, 'diff', '--cached', scrubbed['scrubbedHeadSha'], check=False).stdout),
                ]:
                    meta_path = dirty_dir / meta_name
                    if meta_path.is_symlink() or (os.path.lexists(meta_path) and meta_path.is_dir()):
                        raise RuntimeError(f'Blind trial backup metadata path is invalid: {meta_name}')
                    meta_path.write_bytes(meta_bytes)
                retry_state = {'dir': None, 'idx': 0}
                changed = git(repo, 'diff', '--name-only', '-z', scrubbed['scrubbedHeadSha'], check=False).stdout
                for raw_path in changed.split(b'\0'):
                    if not raw_path:
                        continue
                    rel = os.fsdecode(raw_path)
                    if any((repo / p).is_symlink() for p in parent_paths(rel)):
                        continue
                    src = repo / rel
                    if os.path.lexists(src) and (src.is_symlink() or not src.is_dir()):
                        dst = allocate_backup_dest(dirty_dir, 'files', rel, retry_state)
                        copy_backup_atomic(src, dst)
                for rel in colliding_untracked:
                    src = repo / rel
                    if os.path.lexists(src):
                        dst = allocate_backup_dest(dirty_dir, 'untracked', rel, retry_state)
                        src.rename(dst)
                        parent = src.parent
                        while parent != repo:
                            try:
                                parent.rmdir()
                            except OSError:
                                break
                            parent = parent.parent
                state['dirtyWorkPreserved'] = True
            state['phase'] = 'restoring'
            save(journal, state)
        if original.exists():
            target = original if state['originalIsDirectory'] else Path(state['originalDirectory'])
            hold_restore(target, spec['runId'])
            restore_submodule_entries(state)
            swap_in_original(repo, original, retained, spec)
        # Restore index and worktree via read-tree (never touching HEAD or ORIG_HEAD),
        # then return parked ignored files so paths tracked at proof head are preserved.
        git(repo, 'read-tree', '--reset', '-u', state['originalHead'])
        restore_submodule_entries(state)
        restore_ignored(repo, capsule, state)
        if retained.exists() and not state.get('dirtyWorkPreserved'):
            shutil.rmtree(retained)
        state['phase'] = 'restored'
        save(journal, state)
        clear_restore(repo, spec)
        for name in ['base.objects', 'candidate.objects', 'staged.objects']:
            (capsule / name).unlink(missing_ok=True)
        remove_worker_temp(capsule)
        return {'status': 'restored', 'runId': spec['runId'], 'headSha': state['originalHead']}
    if state['phase'] != 'restoring':
        if not original.exists():
            raise RuntimeError('Blind trial original Git metadata is missing')
        if not (repo / '.git').exists():
            raise RuntimeError('Blind trial restoration lost isolated Git metadata')
        source = original if state['originalIsDirectory'] else Path(state['originalDirectory'])
        head = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()
        if head != spec['baseSha']:
            commits = capsule / 'candidate.objects'
            commits.write_text(head + '\n^' + spec['baseSha'] + '\n')
            pack_into(repo, source, ['--revs'], commits)
        preserve_staged_blobs(repo, capsule, source)
        branch = 'refs/heads/' + spec['branch']
        current = git(repo, 'rev-parse', '--verify', branch, git_dir=source, check=False)
        if current.returncode == 0:
            if current.stdout.decode().strip() != head:
                raise RuntimeError('Blind candidate branch changed during restoration')
        else:
            git(repo, 'update-ref', branch, head, '0' * len(head), git_dir=source)
        state['phase'] = 'restoring'
        state['candidateHead'] = head
        save(journal, state)
    head = state['candidateHead']
    if not state.get('parkedWorkExported'):
        if original.exists() or retained.exists():
            source = retained if retained.exists() else repo / '.git'
            destination = original if state['originalIsDirectory'] and original.exists() else Path(state['originalDirectory'])
            preserve_parked_work(repo, capsule, source, destination)
        state['parkedWorkExported'] = True
        save(journal, state)
    if not state.get('submodulesExported'):
        preserve_submodule_candidates(repo, capsule, state,
                                      retained if retained.exists() else repo / '.git')
        state['submodulesExported'] = True
        save(journal, state)
    # Ignored files return while the isolated Git still names this trial.
    restore_ignored(repo, capsule, state)
    if original.exists():
        # Finish HEAD and the staged index against the original before the swap. After it
        # only the restore marker names the retry, until the journal says restored.
        target = original if state['originalIsDirectory'] else Path(state['originalDirectory'])
        git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/' + spec['branch'], git_dir=target)
        if git(repo, 'rev-parse', 'HEAD', git_dir=target).stdout.decode().strip() != head:
            raise RuntimeError('Restored candidate branch does not match its retained head')
        shutil.copyfile((retained if retained.exists() else repo / '.git') / 'index', target / 'index')
        hold_restore(target, spec['runId'])
        # Relink submodules first: once the original Git is back, workspace inspection
        # (git status) must work before any replay finishes the journal.
        restore_submodule_entries(state)
        swap_in_original(repo, original, retained, spec)
    git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/' + spec['branch'])
    if git(repo, 'rev-parse', 'HEAD').stdout.decode().strip() != head:
        raise RuntimeError('Restored candidate branch does not match its retained head')
    directory = Path(git(repo, 'rev-parse', '--absolute-git-dir').stdout.decode().strip())
    restore_submodule_entries(state)
    if retained.exists():
        shutil.copyfile(retained / 'index', directory / 'index')
        shutil.rmtree(retained)
    state['phase'] = 'restored'
    save(journal, state)
    clear_restore(repo, spec)
    for name in ['base.objects', 'candidate.objects', 'staged.objects']:
        (capsule / name).unlink(missing_ok=True)
    remove_worker_temp(capsule)
    return {'status': 'restored', 'runId': spec['runId'], 'headSha': head}


if __name__ == '__main__':
    request = json.loads(sys.argv[1])
    action = request.pop('action')
    if action == 'plan':
        capsule = Path(request['repo']).resolve().parent / '.farmslot-blind-evals' / request['slotId'] / (request['runId'] + '-' + str(request['slotEpoch']))
        # Plan runs before the swap and before any worker. Never recover identity from a journal.
        repo = Path(request['repo'])
        common = git(repo, 'rev-parse', '--git-common-dir').stdout.decode().strip()
        repo_key = hashlib.sha256(os.path.abspath(repo / common).encode()).hexdigest()
        result = {'status': 'planned', 'capsule': str(capsule), 'repoKey': repo_key}
    else:
        result = {'isolate': isolate, 'boundary': boundary, 'verify': verify, 'probe': probe, 'restore': restore, 'park-ignored': park_ignored, 'park-reinstalled': park_reinstalled,
                  'trial-browser-start': start_trial_browser}[action](request)
    print(json.dumps(result))
