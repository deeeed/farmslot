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


# The worker starts without GitHub credentials, inside a sandbox (blind-git.ts).
# These stand-ins refuse its gh, credential-helper and SSH-transport calls and record them.
BOUNDARY_SCRIPT = '''#!/bin/sh
[ "${0##*/}" = gh ] && set -- gh "$@"
[ "$1 $2" = 'credential get' ] && set -- "$@" "$(sed -n 's/^host=//p')"
printf '%s\\n' "$*" >> ATTEMPTS
echo 'GitHub access is unavailable in this blind eval trial.' >&2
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
COMMAND_MODE=unix2003 exec REAL_PS "$@"
'''
# macOS mktemp ignores TMPDIR and writes under /var/folders, which the trial denies.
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
set -f
IFS=:
for dir in $PATH; do
  real=${dir:-.}/git
  if [ -f "$real" ] && [ -x "$real" ] && ! [ "$real" -ef GIT_WRAPPER_PATH ]; then exec "$real" "$@"; fi
done
echo 'git: command not found' >&2
exit 127
'''
# Facebook idb keeps companion sockets, state, pid and the stderr logs of idb_companion under a fixed
# /tmp/idb (idb.common.constants), whatever TMPDIR says. Logs of other runs there name their
# temporary paths, and Seatbelt denies the directory. boundary/bin/idb runs the idb of the node with
# those constants moved into the trial directory before any idb module copies them. Its sockets
# go in broker, the only directory where Seatbelt admits Unix connects and socket removal.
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
SANDBOX = '/usr/bin/sandbox-exec'
SANDBOX_REQUIRED = 'Blind eval trials need macOS sandbox-exec on the slot node; refusing an unsandboxed worker'
NODE_INSTALLATIONS = ['farmslot-node', 'farmslot-node-dev']


def uses_seatbelt(spec):
    # Proof trials launch without Seatbelt (blind-git.ts usesBlindSeatbelt); verify checks their output.
    return not spec.get('proof')


def require_sandbox():
    if not os.access(SANDBOX, os.X_OK):
        raise RuntimeError(SANDBOX_REQUIRED)


def live_tmux_sockets():
    # Read kernel metadata only; never connect to or issue commands to a server.
    result = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-U', '-u', str(os.getuid()),
                             '-c', 'tmux', '-Fn'], capture_output=True, text=True, timeout=5)
    if result.returncode not in (0, 1):
        raise RuntimeError('Cannot discover tmux sockets for the blind boundary')
    return [line[1:] for line in result.stdout.splitlines() if line.startswith('n/')]


def path_aliases(value):
    path = Path(value).absolute()
    paths = {str(path), str(path.resolve())}
    for item in list(paths):
        for prefix in ['/tmp', '/var']:
            if item == '/private' + prefix or item.startswith('/private' + prefix + '/'):
                paths.add(item[len('/private'):])
            elif item == prefix or item.startswith(prefix + '/'):
                paths.add('/private' + item)
    return sorted(paths)


def tmux_socket_rules(sockets):
    directories = ['/tmp', '/private/tmp']
    if os.environ.get('TMUX_TMPDIR'):
        directories.append(os.environ['TMUX_TMPDIR'])
    roots = {alias for directory in directories
             for alias in path_aliases(Path(directory) / ('tmux-' + str(os.getuid())))}
    inherited = os.environ.get('TMUX', '').rsplit(',', 2)[0]
    paths = {alias for value in sockets + ([inherited] if inherited else [])
             for alias in path_aliases(value)}
    quote = lambda value: json.dumps(value, ensure_ascii=False)
    # Future servers can use arbitrary -S paths or fresh TMUX_TMPDIR roots.
    # Only the root-owned macOS resolver endpoint is needed by worker IP DNS.
    # Unnamed socketpairs remain available for Node and Chrome child processes.
    filters = ['(remote unix-socket)']
    filters += ['(remote unix-socket (subpath %s))' % quote(p) for p in sorted(roots)]
    filters += ['(remote unix-socket (literal %s))' % quote(p) for p in sorted(paths)]
    resolver = ['(remote unix-socket (literal %s))' % quote(p)
                for p in path_aliases('/var/run/mDNSResponder')]
    return ('(deny network-outbound ' + ' '.join(filters) + ')\n'
            + '(allow network-outbound ' + ' '.join(resolver) + ')')


def rename_guard_rules(values):
    # A path-based read denial must survive moving any of its ancestor dirs.
    parents = {str(parent) for value in values for alias in path_aliases(value)
               for parent in Path(alias).parents if str(parent) != '/'}
    return ['(deny file-write-unlink ' + ' '.join(
        '(literal %s)' % json.dumps(p, ensure_ascii=False) for p in sorted(parents)) + ')']


def worker_access_rules(repo):
    quote = lambda value: json.dumps(str(value), ensure_ascii=False)
    rules = []
    # Recipe CDP/dev servers, Metro, databases, local model providers and the
    # visual-review server (which can choose port 0) need TCP. Their complete
    # endpoint set is not captured at boundary creation. Block remote-shell
    # services on every address, including IPv6/mapped IPv4 and loopback aliases.
    rules += ['(deny network-outbound ' + ' '.join(
        '(remote tcp "*:%s")' % port for port in [22, 512, 513, 514]) + ')']
    rules += ['(deny process-exec ' + ' '.join(
        '(literal "/usr/bin/%s")' % name for name in ['ssh', 'scp', 'sftp']) + ')']
    # System ps prints other processes' environments; boundary/bin/ps refuses that.
    rules += ['(deny process-exec ' + ' '.join(
        '(literal %s)' % quote(p) for p in path_aliases('/bin/ps')) + ')']
    # Deployed task helpers and support bundles must remain executable.
    # Hide the rest of both legacy node installations, including dev-stack and
    # pool/project sources. Preserve a task checkout nested inside either root.
    for name in NODE_INSTALLATIONS:
        installation = Path.home() / name
        rules += ['(deny %s (subpath %s))' % (operation, quote(p))
                  for operation in ['file-read*', 'file-write*'] for p in path_aliases(installation)]
        readable = [installation / p for p in ['support', 'node_modules', 'packages/agent-runtime']]
        # Node realpath/module resolution stats ancestors of admitted scripts.
        # Metadata alone does not permit listing directories or reading sources.
        metadata = [installation, installation / 'packages']
        if inside(repo, installation.resolve()):
            readable += [repo]
            metadata += [p for p in repo.parents if inside(p, installation.resolve())]
            rules += ['(allow file-write* (subpath %s))' % quote(p) for p in path_aliases(repo)]
        rules += ['(allow file-read-metadata (literal %s))' % quote(p)
                  for value in metadata for p in path_aliases(value)]
        rules += ['(allow file-read* (subpath %s))' % quote(p)
                  for value in readable for p in path_aliases(value)]
        rules += ['(allow file-read* (literal %s))' % quote(p)
                  for p in path_aliases(installation / 'package.json')]
        # Core setup resolves its slot from the node pool (farmslot internal resolve-slot):
        # the directory and its *.json files are readable, never writable or linkable.
        pool = installation / 'pool'
        rules += ['(allow file-read* (literal %s))' % quote(p) for p in path_aliases(pool)]
        rules += ['(allow file-read* (regex %s))' % quote('^' + re.escape(p) + '/[^/]+[.]json$')
                  for p in path_aliases(pool)]
        rules += ['(deny file-link (subpath %s))' % quote(p) for p in path_aliases(pool)]
    rules += rename_guard_rules([Path.home() / name for name in NODE_INSTALLATIONS])
    return rules


def gateway_homes():
    home = Path.home()
    homes = {home / '.farmslot', *(p for p in home.glob('.farmslot*') if p.is_dir())}
    homes.update(Path(os.path.expanduser(os.environ[name]))
                 for name in ['FARMSLOT_HOME', 'FARMSLOT_CONFIG_DIR'] if os.environ.get(name))
    return homes


def gateway_network_ports(spec):
    # Read only URL fields before sandbox entry. Never return/log credential
    # fields or parser exceptions, which can include the original secret bytes.
    # Wildcard ports cover DNS aliases, LAN, IPv6 and mapped IPv4 without a
    # resolution race. Shared HTTP(S) ports must remain usable by providers.
    ports = {7777, 7778, 7801, 8808, 8809}  # CLI/server + TLS, desktop/worktree validation.
    urls = []
    homes = gateway_homes()
    configs = homes | {p / 'config' for p in homes}
    for root in sorted(configs):
        file = root / 'gateways.json'
        try:
            profiles = json.loads(file.read_text())
            urls += [('profile ' + json.dumps(name), profile['url'])
                     for name, profile in profiles['gateways'].items()]
        except FileNotFoundError:
            continue  # Absent homes/config layouts do not contribute endpoints.
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            raise RuntimeError('Cannot discover gateway endpoints for the blind boundary') from None
    for name in ['GATEWAY_URL', 'GW_URL', 'FARMSLOT_GATEWAY', 'VITE_FARMSLOT_GATEWAY_URL']:
        value = os.environ.get(name)
        # FARMSLOT_GATEWAY can also name a profile; every profile is read above.
        if value and (name != 'FARMSLOT_GATEWAY' or '://' in value):
            urls.append((name, value))
    def add_gateway_port(source, port):
        if port in (80, 443):
            print('Blind boundary: %s uses shared port %s; relying on credential hiding. '
                  'Use a dedicated gateway port for transport isolation.' % (source, port),
                  file=sys.stderr)
        else:
            ports.add(port)
    for source, value in urls:
        try:
            url = urlsplit(value)
            if url.scheme not in ['ws', 'wss', 'http', 'https'] or not url.hostname:
                raise ValueError()
            add_gateway_port(source, boundary_port(url.port if url.port is not None
                             else (443 if url.scheme in ['wss', 'https'] else 80)))
        except (ValueError, TypeError, AttributeError):
            raise RuntimeError('Invalid gateway endpoint for the blind boundary') from None
    for name in ['GATEWAY_PORT', 'GW_PORT', 'FARMSLOT_GATEWAY_TLS_PORT']:
        if os.environ.get(name):
            add_gateway_port(name, boundary_port(os.environ[name]))
    resources = spec.get('slotResourcePorts', {})
    for name, port in resources.items():
        if boundary_port(port) in ports:
            print('Blind boundary: denied gateway port %s collides with slot resource %s; '
                  'configure a distinct port.' % (port, json.dumps(name)), file=sys.stderr)
    # Slot capability browsers can run outside the seatbelt via LaunchServices.
    # Never exempt them. The blind harness spawns its own contained browser on
    # a fresh port, independent of configured slot and operator CDP endpoints.
    cdp_ports = {9323}
    for profile in Path.home().glob('.chrome-farmslot-*'):
        suffix = profile.name.removeprefix('.chrome-farmslot-')
        if suffix.isdigit():
            cdp_ports.add(boundary_port(suffix))
    if os.environ.get('FARMSLOT_CDP_PORT'):
        cdp_ports.add(boundary_port(os.environ['FARMSLOT_CDP_PORT']))
    if resources.get('cdp_port'):
        cdp_ports.add(boundary_port(resources['cdp_port']))
    ports |= cdp_ports
    ports -= {80, 443}
    return ports


def gateway_network_rules(spec, ports=None):
    return '(deny network-outbound ' + ' '.join(
        '(remote tcp "*:%s")' % port for port in sorted(gateway_network_ports(spec) if ports is None else ports)) + ')'


def boundary_port(value):
    if not str(value).isdigit() or not 1 <= int(value) <= 65535:
        raise RuntimeError('Invalid control-plane port for the blind boundary')
    return int(value)


def operator_browser_paths():
    # Paths/aliases only. Never open browser files, including DevToolsActivePort.
    home = Path.home()
    support = home / 'Library/Application Support'
    protected = [support / name for name in ['Google/Chrome', 'Google/Chrome Beta',
                 'Google/Chrome Canary', 'Google/Chrome Dev', 'Google/Chrome for Testing',
                 'Chromium', 'Chrome for Testing']]
    protected += [home / '.chrome-farmslot-9323', *home.glob('.chrome-farmslot-*')]
    if os.environ.get('FARMSLOT_CDP_PROFILE'):
        protected.append(Path(os.path.expanduser(os.environ['FARMSLOT_CDP_PROFILE'])))
    # Worker profiles live in the slot runtime, outside these operator stores.
    return protected


def gateway_credential_paths():
    # Discover paths/aliases only. Protect both legacy and layout-2 profiles,
    # including inactive homes and pool overrides.
    home = Path.home()
    homes = gateway_homes()
    configs = homes | {p / 'config' for p in homes}
    names = ['gateways.json', 'credentials.json', 'provider-accounts.json',
             'active-provider-accounts.json', 'node.secret', 'providers.env']
    protected = [p / name for p in configs for name in names]
    # Include existing atomic-write/backup files and individually symlinked secrets.
    protected += [p for root in configs for name in names + ['*.secret']
                  for p in root.glob(name + '*')]
    protected += [p / relative for p in homes for relative in ['node-link', 'state/node-link']]
    installations = {home / name for name in NODE_INSTALLATIONS}
    installations.update(p / 'code/node' for p in homes)
    installations.update(Path(os.path.expanduser(os.environ[name]))
                         for name in ['FARMSLOT_ROOT', 'FARMSLOT_WORKSPACE'] if os.environ.get(name))
    # Node reconnect reads .env at its install root and every ancestor. CLI/CDP
    # also load checkout .env.ports. Product runtime files elsewhere stay usable.
    control_roots = {Path(alias) for p in installations for alias in path_aliases(p)}
    control_roots |= {parent for p in list(control_roots) for parent in p.parents}
    protected += [p / name for p in control_roots for name in ['.env', '.env.ports']]
    protected += [p for root in control_roots for p in root.glob('.env.*')]
    # Deployed node-link authentication uses the node token in these declarations.
    for directory, pattern in [('Library/LaunchAgents', '*farmslot*.plist*'),
                               ('.config/systemd/user', '*farmslot*.service*')]:
        protected += list((home / directory).glob(pattern))
    return protected


def operator_shell_secret_paths():
    # Shell startup files export operator credentials; path_aliases adds each
    # resolved dotfiles target. The worker's own ZDOTDIR is the empty boundary/shell.
    home = Path.home()
    homes = {home} | ({Path(os.path.expanduser(os.environ['ZDOTDIR']))} if os.environ.get('ZDOTDIR') else set())
    startup = ['.zshenv', '.zshrc', '.zprofile', '.zlogin', '.zlogout', '.zsh_history', '.zsh_sessions']
    protected = [root / name for root in homes for name in startup]
    protected += [home / name for name in [
        '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.bash_history', '.profile',
        '.config/secrets', '.netrc', '.npmrc', '.yarnrc', '.pypirc',
        '.docker/config.json', '.git-credentials', '.aws', '.kube/config', '.gnupg']]
    return protected


def worker_private_rules(spec, capsule):
    quote = lambda value: json.dumps(str(value), ensure_ascii=False)
    rules = []
    # These denials come after every read exception, including the boundary and
    # node_modules. Resolve symlinks before entering the sandbox as well.
    protected = [Path.home() / '.ssh', Path.home() / '.pi/agent/settings.json',
                 capsule / 'boundary/sandbox.sb'] + gateway_credential_paths() + operator_browser_paths()
    protected += operator_shell_secret_paths()
    for value in protected:
        rules += ['(deny %s (subpath %s))' % (operation, quote(p))
                  for operation in ['file-read*', 'file-write*'] for p in path_aliases(value)]
    # The basename remains protected even when a checkout's parent is renamed.
    rules += ['(deny %s (regex #"/blind-git[.](py|ts|js)$"))' % operation
              for operation in ['file-read*', 'file-write*']]
    # A later-created profile or a custom CLI home must not bypass the boundary.
    rules += ['(deny %s (regex #"/(gateways[.]json|credentials[.]json|provider-accounts[.]json|active-provider-accounts[.]json|node[.]secret|providers[.]env)([./]|$)"))' % operation
              for operation in ['file-read*', 'file-write*']]
    rules += rename_guard_rules(protected)
    # Yarn reads ~/.yarnrc.yml in every project; an absent file must read as absent, not EPERM.
    yarnrc = Path.home() / '.yarnrc.yml'
    rules += ['(deny file-write* file-link (subpath %s))' % quote(p) for p in path_aliases(yarnrc)]
    rules += rename_guard_rules([yarnrc])
    # Hide directory listings while allowing Pi and the shell to look up tools by name.
    # The launch keeps a configured PI_CODING_AGENT_DIR, so cover the home Pi actually uses.
    pi_homes = [blind_pi_home(spec, capsule)[1]]
    if os.environ.get('PI_CODING_AGENT_DIR'):
        pi_homes.append(Path(os.path.expanduser(os.environ['PI_CODING_AGENT_DIR'])))
    runtime_tools = [home / 'bin' for home in pi_homes]
    runtime_tools += [capsule / 'boundary/bin', capsule / 'boundary/libexec']
    rules += ['(deny file-read-data (literal %s))' % quote(p)
              for directory in runtime_tools for p in path_aliases(directory)]
    # Pi loads extensions inside this same seatbelt. File rules cannot distinguish
    # Pi's loader from its tool children; denying extension sources breaks startup.
    return rules


def slot_launch_dirs(spec, repo, checkouts):
    # Slot runtimes sit beside the checkouts (scripts/lib/runner-runtime.cjs) and
    # hold every slot's tmux launch scripts. The gateway passes each slot's launch
    # directory, own slot first; the fallback mirrors its default layout.
    return [Path(os.path.expanduser(p)) for p in spec.get('launchDirs', [])] or [
        p.parent / '.farmslot-runtime' / p.name / '.agent/.launch' for p in [repo] + checkouts]


def slot_runtime_rules(spec, repo, checkouts):
    quote = lambda value: json.dumps(str(value), ensure_ascii=False)
    launches = slot_launch_dirs(spec, repo, checkouts)
    own = launches[0].parent.parent
    trees = sorted({p.parent.parent.parent for p in launches
                    if p.parent.parent.parent.name == '.farmslot-runtime'})
    operations = ['file-read*', 'file-write*', 'file-link']
    # Every slot runtime is denied except this slot's own, which holds the
    # worker's runner homes and observability bundle.
    keep = ' '.join('(subpath %s)' % quote(p) for p in path_aliases(own))
    rules = ['(deny %s (require-all (subpath %s) (require-not (require-any %s))))'
             % (operation, quote(p), keep)
             for operation in operations for tree in trees for p in path_aliases(tree)]
    # Node realpath stats the root on the way to the own runtime's extensions.
    rules += ['(allow file-read-metadata (literal %s))' % quote(p)
              for tree in trees for p in path_aliases(tree)]
    rules += ['(deny %s (subpath %s))' % (operation, quote(p))
              for operation in operations for launch in launches for p in path_aliases(launch)]
    # Slots this node does not list keep the same layout.
    rules += ['(deny %s (regex #"/[.]farmslot-runtime/[^/]+/[.]agent/[.]launch(/|$)"))' % operation
              for operation in operations]
    return rules + rename_guard_rules(trees + launches)


# Operator credential stores, runner sessions and transcripts under HOME;
# gateway_homes() adds every farm home.
HOME_SECRET_STORES = ['.claude', '.codex', '.pi', '.grok', '.gemini', '.config', 'farm-paths-brief',
                      'xreview', 'Library/Application Support', 'Library/Preferences',
                      'Library/HTTPStorages', 'Library/Keychains', 'Library/Cookies']
# Operator stores at the root of a data volume that holds slot checkouts.
VOLUME_SECRET_STORES = ['lanes', 'slot-retained', 'xreview', 'dev/xreview-personal', '*archive*']


def blind_runner_home(spec, capsule, store):
    runtime = slot_launch_dirs(spec, Path(spec['repo']).resolve(), [])[0].parent.parent
    return runtime / store, runtime / store / capsule.name


def blind_pi_home(spec, capsule):
    # Pi's operator home holds its logins and every session, and Pi refuses an
    # unreadable auth.json. A blind Pi without its own home gets one per trial.
    return blind_runner_home(spec, capsule, '.blind-pi')


def blind_claude_home(spec, capsule):
    # Claude cannot read ~/.claude/settings.json in the sandbox, where the operator
    # accepted bypass mode, and stops on that prompt. A sandboxed trial gets its own home.
    return blind_runner_home(spec, capsule, '.blind-claude')


# Providers the Farmslot Pi extension registers for a blind worker, and the
# variable each takes its key from at runtime.
PI_STATIC_PROVIDER_KEYS = {'litellm': 'LITELLM_API_KEY', 'ollama': 'OLLAMA_API_KEY'}
PI_STATIC_PROVIDER_FIELDS = ['baseUrl', 'api', 'compat', 'models']
PI_STATIC_MODEL_FIELDS = ['id', 'name', 'api', 'reasoning', 'input', 'inputLimits', 'cost',
                          'contextWindow', 'maxTokens', 'thinkingLevelMap', 'compat']


def check_runner_home(spec, capsule, name, owner):
    # A configured home inside a denied store would reopen the operator's logins.
    configured = os.environ.get(name)
    if not configured:
        return None
    home = Path(os.path.expanduser(configured)).resolve()
    repo = Path(spec['repo']).resolve()
    if any(inside(home, Path(p).resolve()) for p in host_secret_paths(spec, repo, capsule, [])):
        raise RuntimeError('Blind trial %s %s is inside a store the blind sandbox denies; '
                           'unset it so the trial uses its own %s home' % (name, json.dumps(configured), owner))
    return home


def check_pi_agent_dir(spec, capsule):
    check_runner_home(spec, capsule, 'PI_CODING_AGENT_DIR', 'Pi')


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


def open_private_dir(path, owner, parent=None):
    # Everything below goes through this descriptor, so replacing the path later redirects nothing.
    try:
        directory = os.open(path if parent is None else path.name,
                            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    except OSError:
        raise RuntimeError('Blind trial %s home is not a private directory' % owner) from None
    if os.fstat(directory).st_uid != os.getuid():
        os.close(directory)
        raise RuntimeError('Blind trial %s home is not a private directory' % owner)
    return directory


def write_private_json(directory, target, value):
    # A fresh exclusive temporary file, never an existing path or link, then an
    # atomic rename that replaces any link at target.
    name = '.%s.%s.pending' % (target.lstrip('.').split('.')[0], os.urandom(8).hex())
    handle = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    with os.fdopen(handle, 'w') as file:
        file.write(json.dumps(value, indent=1) + '\n')
    os.replace(name, target, src_dir_fd=directory, dst_dir_fd=directory)


def read_private_json(directory, name):
    # The worker can replace this file too: a link, another file type or broken JSON reads as
    # empty, so its content is never taken from outside the trial home.
    try:
        with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)) as file:
            value = json.load(file) if stat.S_ISREG(os.fstat(file.fileno()).st_mode) else {}
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def prepare_blind_claude_home(spec, capsule, approved_key=''):
    # Answers Claude's startup questions before it starts: onboarding, this checkout's trust,
    # bypass mode and, for a worker that receives one, the API key. Holds no login.
    homes, home = blind_claude_home(spec, capsule)
    homes.mkdir(mode=0o700, parents=True, exist_ok=True)
    parent = open_private_dir(homes, 'Claude')
    try:
        try:
            os.mkdir(home.name, 0o700, dir_fd=parent)
        except FileExistsError:
            pass  # A retained trial's home, or whatever replaced it: opening it decides.
        directory = open_private_dir(home, 'Claude', parent)
    finally:
        os.close(parent)
    try:
        seed_claude_home(spec, directory, approved_key)
    finally:
        os.close(directory)
    link = capsule / 'boundary/claude-config'
    if not link.is_symlink():
        link.symlink_to(home)


def seed_claude_home(spec, directory, approved_key):
    settings = read_private_json(directory, 'settings.json')
    if settings.get('skipDangerousModePermissionPrompt') is not True:
        write_private_json(directory, 'settings.json', {**settings, 'skipDangerousModePermissionPrompt': True})
    # A retained trial keeps what Claude recorded here; only missing answers are written.
    config = read_private_json(directory, '.claude.json')
    entry = lambda value: value if isinstance(value, dict) else {}
    projects = entry(config.get('projects'))
    seeded = {**config, 'hasCompletedOnboarding': True, 'bypassPermissionsModeAccepted': True,
              'projects': {**projects, **{path: {**entry(projects.get(path)), 'hasTrustDialogAccepted': True}
                                          for path in {spec['repo'], str(Path(spec['repo']).resolve())}}}}
    if approved_key:
        # Claude records an approved key by its last 20 characters.
        responses = entry(config.get('customApiKeyResponses'))
        approved = responses.get('approved')
        approved = approved if isinstance(approved, list) else []
        if approved_key[-20:] not in approved:
            approved = approved + [approved_key[-20:]]
        seeded['customApiKeyResponses'] = {'rejected': [], **responses, 'approved': approved}
    if seeded != config:
        write_private_json(directory, '.claude.json', seeded)


def check_configured_claude_home(configured, profile):
    # An operator-chosen home outside the denied stores: never written, so it must be complete.
    # Read through the sandbox: what the worker cannot open does not count.
    def field(name, *keys):
        read = subprocess.run([SANDBOX, '-f', str(profile), '/bin/cat', str(configured / name)], capture_output=True)
        try:
            value = json.loads(read.stdout)
        except ValueError:
            return None
        for key in keys:
            value = value.get(key) if isinstance(value, dict) else None
        return value
    if (field('settings.json', 'skipDangerousModePermissionPrompt') is not True
            and field('.claude.json', 'bypassPermissionsModeAccepted') is not True):
        raise RuntimeError('Blind trial CLAUDE_CONFIG_DIR %s has not accepted bypass mode, so Claude would stop on '
                           'that prompt; accept it there or unset it so the trial uses its own Claude home'
                           % json.dumps(str(configured)))
    token = field('.credentials.json', 'claudeAiOauth', 'accessToken')
    return isinstance(token, str) and bool(token.strip())


def claude_ready(spec):
    # Runs in the worker's launch environment right before a sandboxed Claude starts. Without a
    # login it would show a normal composer and fail every request. Reports names, never values.
    capsule = Path(spec['capsule'])
    configured = check_runner_home(spec, capsule, 'CLAUDE_CONFIG_DIR', 'Claude')
    homes = json.dumps(str(blind_claude_home(spec, capsule)[0]), ensure_ascii=False)
    profile = capsule / 'boundary/sandbox.sb'
    if homes not in profile.read_text():
        raise RuntimeError('Blind trial sandbox was prepared by an earlier Farmslot and does not deny other '
                           "trials' Claude homes; start a new trial")
    stored = configured is not None and check_configured_claude_home(configured, profile)
    # Only a native host sees the environment its worker gets, so it checks the login at launch.
    at_launch = spec.get('loginAtLaunch')
    if not stored and not at_launch and not any(os.environ.get(name, '').strip() for name in spec['authEnvironment']):
        raise RuntimeError('Blind Claude trial has no login: its sandbox denies ~/.claude and the macOS keychain. '
                           'Export one of %s in the startup file of the shell or tmux server that launches '
                           'workers on this machine, then retry' % ', '.join(spec['authEnvironment']))
    if configured is None:
        prepare_blind_claude_home(spec, capsule, os.environ.get('ANTHROPIC_API_KEY', '').strip())
    return {'status': 'ready'}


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
    directory = open_private_dir(target.parent, 'Pi')
    try:
        write_private_json(directory, target.name, {'providers': static})
    finally:
        os.close(directory)


def host_secret_paths(spec, repo, capsule, checkouts):
    home = Path.home()
    denied = [home / name for name in HOME_SECRET_STORES] + sorted(gateway_homes())
    # Other trials' runner homes in this slot runtime.
    denied += [blind_pi_home(spec, capsule)[0], blind_claude_home(spec, capsule)[0]]
    # The gateway passes the node's farm home, data, archive and run roots.
    denied += [Path(os.path.expanduser(p)) for p in spec.get('hostDeniedRoots', [])]
    volumes = {Path(*p.parts[:3]) for p in [repo] + checkouts
               if len(p.parts) > 3 and p.parts[1] == 'Volumes'}
    for volume in sorted(volumes):
        denied += [p for name in VOLUME_SECRET_STORES
                   for p in (volume.glob(name) if '*' in name else [volume / name])]
    # Node-local additions from the machine environment, colon separated.
    denied += [Path(os.path.expanduser(p))
               for p in os.environ.get('FARMSLOT_BLIND_DENIED_PATHS', '').split(':') if p]
    return denied


def host_secret_rules(spec, repo, capsule, checkouts):
    quote = lambda value: json.dumps(str(value), ensure_ascii=False)
    # The worker's own checkout, capsule, slot runtime and runner homes stay usable.
    writable = [repo, capsule, slot_launch_dirs(spec, repo, checkouts)[0].parent.parent,
                blind_pi_home(spec, capsule)[1], blind_claude_home(spec, capsule)[1]]
    # Read-only: pinned task CLIs, installed node code and Pi's managed fd/rg.
    readable = writable + [Path.home() / '.pi/agent/bin']
    readable += [h / p for h in gateway_homes() for p in ['task-pins', 'state/task-pins', 'code']]
    readable += [Path(os.path.expanduser(p)) for p in spec.get('hostReadableRoots', [])]
    home = Path.home().resolve()
    roots = sorted({Path(p) for value in host_secret_paths(spec, repo, capsule, checkouts)
                    for p in [Path(value).resolve()] if not inside(home, p)})
    rules, metadata = [], set()
    for operations, kept in [(['file-read*'], readable), (['file-write*', 'file-link'], writable)]:
        kept = [Path(p).resolve() for p in kept]
        for root in roots:
            inner = [p for p in kept if inside(p, root)]
            if root in inner:
                continue
            keep = ' '.join('(subpath %s)' % quote(a) for p in inner for a in path_aliases(p))
            # Node realpath stats each ancestor on the way to an admitted path.
            metadata |= {a for p in inner for parent in [p, *p.parents]
                         if inside(parent, root) and parent != p for a in path_aliases(parent)}
            rules += [('(deny %s (require-all (subpath %s) (require-not (require-any %s))))'
                       % (operation, quote(a), keep)) if keep
                      else '(deny %s (subpath %s))' % (operation, quote(a))
                      for operation in operations for a in path_aliases(root)]
    rules += ['(allow file-read-metadata (literal %s))' % quote(p) for p in sorted(metadata)]
    return rules + rename_guard_rules(roots)


def private_records(directory):
    try:
        found = os.lstat(directory)
    except FileNotFoundError:
        return True  # A launch outside the trial may still create it at this path.
    return stat.S_ISDIR(found.st_mode) and found.st_uid == os.getuid()


def host_capture_locks():
    # capture-helper keeps one ScreenCaptureKit owner per login user with a flock on this fixed
    # host path (packages/capture-helper CaptureAccess.swift); a per-trial lock would let two
    # owners stop each other's streams. Both spellings, never resolved through the filesystem.
    name = 'capture-helper-%d.lock' % os.getuid()
    return ['/private/tmp/' + name, '/tmp/' + name]


def prepare_host_capture_lock():
    # The worker may not create it, so preparation does.
    try:
        fd = os.open(host_capture_locks()[0], os.O_CREAT | os.O_RDONLY | os.O_NOFOLLOW
                     | os.O_CLOEXEC | os.O_NONBLOCK, 0o600)
    except OSError:
        return  # A link or other entry there: capture_lock_rules then admits nothing.
    os.close(fd)


def capture_lock_rules():
    # Reading only: flock needs no write access, so a worker can hold the host lock but cannot
    # write it, replace it or pass bytes to another trial through it. Only the operator's own
    # single-link regular file, as opened now; anything else there gets no allowance.
    try:
        fd = os.open(host_capture_locks()[0], os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    except OSError:
        return []
    try:
        found = os.fstat(fd)
    finally:
        os.close(fd)
    if not stat.S_ISREG(found.st_mode) or found.st_uid != os.getuid() or found.st_nlink != 1:
        return []
    quote = lambda value: json.dumps(value, ensure_ascii=False)
    return ['(allow file-read-metadata file-read-data (require-all (vnode-type REGULAR-FILE) '
            '(literal %s)))' % quote(p) for p in host_capture_locks()] + \
        ['(deny file-write* file-link (literal %s))' % quote(p) for p in host_capture_locks()]


def shared_temp_roots():
    return ['/tmp', '/var/tmp', '/var/folders', tempfile.gettempdir()]


def capture_helper(spec):
    # The file the node service runs (host-services/node-capture-helper.ts), resolved. Never one
    # in shared temp or a blind capsule: its read allowance would reopen what the profile denies.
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


def capture_helper_rules(spec):
    # A farm install hides its other packages (worker_access_rules): admit that one binary, which
    # resolvers stat before they run it, and its ancestors' metadata for realpath.
    helper = capture_helper(spec)
    if not helper:
        return []
    quote = lambda value: json.dumps(value, ensure_ascii=False)
    rules = ['(allow file-read* (literal %s))' % quote(p) for p in path_aliases(helper)]
    rules += ['(allow file-read-metadata (literal %s))' % quote(p)
              for parent in Path(helper).parents for p in path_aliases(parent)]
    return rules


def shared_temp_read_rules(temporary):
    # Files other runs left in /tmp can hold the reference answer: a denied `> /tmp/x` must not
    # be followed by reading an older x. /var/folders stays readable: dyld, CFPreferences and
    # CoreSimulator keep per-user caches there.
    quote = lambda value: json.dumps(value, ensure_ascii=False)
    shared = [p for value in ['/tmp', '/var/tmp'] for p in path_aliases(value)]
    rules = ['(deny file-read* (subpath %s))' % quote(p) for p in shared]
    # realpath and stat pass through the directories themselves; their listing stays denied.
    rules += ['(allow file-read-metadata (literal %s))' % quote(p) for p in shared]
    # The browser launcher (packages/adapter-web/src/chrome-args.cjs) checks here that no earlier
    # launch still holds its CDP port. Only those records (port, profile, lease) are readable.
    # The paths are fixed: resolving a link planted there would reopen whatever it points to.
    records = '/tmp/farmslot-browser-validation-%d' % os.getuid()
    if private_records(records):
        for p in [records, '/private' + records]:
            rules += ['(allow file-read-metadata (literal %s))' % quote(p),
                      '(allow file-read* (require-all (vnode-type REGULAR-FILE) (regex %s)))'
                      % quote('^' + re.escape(p) + '/port-[0-9]+[.]json$')]
    if temporary.exists():
        rules += ['(allow file-read* (subpath %s))' % quote(p) for p in path_aliases(temporary)]
    return rules


def sandbox_profile(spec, capsule, tmux_sockets=None, network_ports=None):
    # Deny reads of other slot checkouts, the original checkout a linked worktree
    # shares objects with, every blind capsule except this boundary, and the
    # GitHub CLI login. Later rules take precedence.
    repo = Path(spec['repo']).resolve()
    checkouts = [Path(os.path.expanduser(path)).resolve() for path in spec.get('siblingRepos', [])]
    state = json.loads((capsule / 'state.json').read_text())
    if not state['originalIsDirectory']:
        common = Path(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir',
                          git_dir=state['originalDirectory']).stdout.decode().strip()).resolve()
        checkouts += [common, common.parent] if common.name == '.git' else [common]
    denied = [path for path in checkouts if path != repo and path not in repo.parents]
    capsules = {path.parent / '.farmslot-blind-evals' for path in [repo] + checkouts}
    denied += sorted(capsules) + [(Path.home() / '.config' / 'gh').resolve()]
    quote = lambda path: json.dumps(str(path), ensure_ascii=False)
    # Shared temp is never worker-owned. Reopen only this checkout's admitted
    # writes below and the boundary-allocated temp directory, not ambient TMPDIR.
    temporary = capsule / 'boundary/tmp'
    shared_temp = shared_temp_roots()
    rules = ['(version 1)', '(allow default)',
                      *['(deny file-write* (subpath %s))' % quote(p)
                        for value in shared_temp for p in path_aliases(value)],
                      *shared_temp_read_rules(temporary),
                      '(allow file-write* (subpath %s))' % quote(repo),
                      *worker_access_rules(repo),
                      '(deny file-read* ' + ' '.join('(subpath %s)' % quote(path) for path in denied) + ')',
                      '(allow file-read* (subpath %s))' % quote((capsule / 'boundary').resolve())]
    # Node realpath stats each ancestor of a boundary path, such as RECIPE_RN_IDB_PATH.
    rules += ['(allow file-read-metadata (literal %s))' % quote(p)
              for parent in (capsule / 'boundary').resolve().parents
              if any(inside(parent, c.resolve()) for c in capsules) for p in path_aliases(parent)]
    # Restore trusts the retained journal and stores. Protect this capsule and
    # all sibling trees after checkout/runtime exceptions, including aliases.
    protected_capsules = capsules | {capsule}
    rules += ['(deny file-write* file-link (subpath %s))' % quote(p)
              for value in sorted(protected_capsules) for p in path_aliases(value)]
    rules += rename_guard_rules(protected_capsules)
    rules += ['(allow file-write* (literal %s))' % quote(p)
              for name in ['attempts.log', 'git-trace.jsonl']
              for p in path_aliases(capsule / 'boundary' / name)]
    # Instance pool, runs and projects stay read-only, even through worker-created links.
    rules += ['(deny file-write* (subpath %s))' % quote(Path(os.path.expanduser(p)).resolve())
              for p in spec.get('farmConfigRoots', [])]
    rules += [tmux_socket_rules(tmux_sockets or []), gateway_network_rules(spec, network_ports)]
    if temporary.exists():
        rules += ['(allow file-write* (subpath %s))' % quote(p) for p in path_aliases(temporary)]
        broker = worker_temp(capsule) / 'broker'
        # Use only physical allocation aliases. Ordinary SBPL strings decode
        # JSON escapes before regex compilation; #"..." retains backslashes.
        rules += ['(allow network-outbound (remote unix-socket (regex %s)))'
                  % quote('^' + re.escape(p) + '/[^/]+$') for p in path_aliases(broker)]
        # Only bind sockets directly in this fixed directory. In particular a
        # directory rename must never import a foreign socket into an allowance.
        rules += ['(deny file-write* file-link (require-all (subpath %s) '
                  '(require-not (vnode-type SOCKET))))' % quote(p)
                  for p in path_aliases(broker)]
        # Also block two-step imports: move a containing directory into general
        # temp, then rename/link its socket into the broker. Chromium may bind
        # its singleton in general temp, but cannot move it into the broker.
        rules += ['(deny file-write-unlink file-link (require-all (vnode-type SOCKET) '
                  '(require-not (require-any ' + ' '.join('(subpath %s)' % quote(p)
                      for p in path_aliases(broker)) + '))))']
        # Keep the allocated root and its routing link fixed across retained launches.
        rules += ['(deny file-write* (literal %s))' % quote(p) for p in path_aliases(temporary)]
        rules += rename_guard_rules([temporary.resolve() / 'owned-entry'])
    rules += capture_lock_rules()
    # Check the source vnode as well as the destination path: an external
    # control socket must not acquire the trial directory's connect allowance.
    rules += ['(deny file-write* file-link (require-all (vnode-type SOCKET) '
              '(require-not (require-any ' + ' '.join('(subpath %s)' % quote(p)
                  for p in path_aliases(temporary)) + '))))']
    rules += ['(deny file-write* (subpath %s))' % quote((capsule / 'boundary/bin').resolve())]
    # A worker holding the trial browser lock would stall restore.
    rules += ['(deny file-read* file-write* (literal %s))' % quote(p)
              for p in path_aliases(capsule / 'boundary/trial-browser.lock')]
    # Tmux launch scripts inline the node's pool environment, credentials included.
    rules += ['(deny %s (subpath %s))' % (operation, quote(p))
              for operation in ['file-read*', 'file-write*', 'file-link'] for p in path_aliases(repo / '.agent/.launch')]
    rules += slot_runtime_rules(spec, repo, checkouts)
    rules += worker_private_rules(spec, capsule)
    rules += capture_helper_rules(spec)
    # Last: no later allowance reopens a credential store or shared idb state.
    rules += host_secret_rules(spec, repo, capsule, checkouts)
    rules += shared_idb_rules()
    return '\n'.join(rules + [''])


IDB_DISCOVERY_S = 30


def idb_python(candidate, deadline):
    # The Python that runs one idb script, read from its shebang (pipx writes a #!/bin/sh line
    # that execs the venv Python for paths with spaces), and its virtualenv, if it imports idb.
    try:
        with open(candidate, 'rb') as script:
            lines = script.read(4096).decode(errors='replace').splitlines()[:2] + ['', '']
    except OSError:
        return None, None  # Removed or unreadable since the listing: not a client to run.
    command = lines[0][2:].split() if lines[0].startswith('#!') else []
    if command == ['/bin/sh']:
        pipx = re.fullmatch("'''exec' '([^']+)' \"\\$0\" \"\\$@\"", lines[1])
        command = [pipx.group(1)] if pipx else []
    if command[:1] == ['/usr/bin/env'] and len(command) == 2:
        command = [shutil.which(command[1]) or '']
    python = command[0] if len(command) == 1 else ''
    if not os.path.isabs(python) or not os.path.isfile(python) or not os.access(python, os.X_OK):
        return None, None
    check = ('import importlib.util, json, sys\ndel sys.path[0]\n'
             'import idb.common.constants as c\n'
             'missing = [n for n in %r if not isinstance(getattr(c, n, None), str)]\n'
             'missing or importlib.util.find_spec("idb.cli.main") is None or print(json.dumps(\n'
             '    {"idb": True, "venv": sys.prefix if sys.prefix != sys.base_prefix else None}))'
             % IDB_CONSTANTS)
    try:
        found = subprocess.run([python, '-E', '-B', '-c', check], cwd='/', capture_output=True,
                               text=True, timeout=max(deadline - time.monotonic(), 0.1))
    except (OSError, subprocess.TimeoutExpired):
        # An interpreter that cannot start, or not within the discovery bound, runs no client.
        return None, None
    try:
        answer = json.loads(found.stdout) if found.returncode == 0 else None
    except ValueError:
        return None, None  # Not the probe answer: whatever ran is not a Python with idb.
    if not isinstance(answer, dict) or answer.get('idb') is not True:
        return None, None
    return python, answer.get('venv')


def write_idb_wrapper(capsule):
    # Returns the virtualenv of the client, which Seatbelt must let it read (pipx keeps them in the
    # denied Application Support). A node without idb gets no wrapper, and adapter-rn skips the
    # missing RECIPE_RN_IDB_PATH file as it does an unset path. An idb this cannot redirect gets a
    # refusing stand-in, so neither adapter-rn nor PATH falls back to the shared /tmp/idb client.
    wrapper = capsule / 'boundary/bin/idb'
    wrapper.unlink(missing_ok=True)
    own = wrapper.resolve()
    found = [Path(d) / 'idb' for d in os.environ.get('PATH', '').split(os.pathsep) if d]
    for value in IDB_LOCATIONS:
        found += [Path(p) for p in sorted(glob.glob(os.path.expanduser(value)))]
    clients = {p.resolve(): None for p in found if p.is_file() and os.access(p, os.X_OK)}
    clients.pop(own, None)
    if not clients:
        return None
    deadline = time.monotonic() + IDB_DISCOVERY_S
    for client in clients:
        python, venv = idb_python(client, deadline) if time.monotonic() < deadline else (None, None)
        if python:
            break
    else:
        wrapper.write_text(IDB_REFUSAL)
        wrapper.chmod(0o700)
        return None
    temporary = worker_temp(capsule)
    state, broker = str(temporary / 'idb'), str(temporary / 'broker')
    main = IDB_MAIN % {'broker': json.dumps(broker), 'state': json.dumps(state)}
    wrapper.write_text(IDB_WRAPPER % {'state': shlex.quote(state), 'python': shlex.quote(python),
                                      'main': shlex.quote(main)})
    wrapper.chmod(0o700)
    return venv if isinstance(venv, str) and (Path(venv) / 'pyvenv.cfg').is_file() else None


def shared_idb_rules():
    # Last, after every temp allowance. file-test-existence too: without it mkdir answers EEXIST
    # and access() succeeds for an existing denied path, so a probe still learns it is there.
    quote = lambda value: json.dumps(value, ensure_ascii=False)
    return ['(deny file-read* file-write* file-link file-test-existence (subpath %s))' % quote(p)
            for p in path_aliases('/tmp/idb')]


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
    # which the worker can neither write nor read, and the kernel releases it
    # when its holder exits, so an interrupted start leaves nothing to take over.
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
    # Runs the sandboxed start holding the capsule lock on fd 9 for its whole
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
    if uses_seatbelt(spec):
        require_sandbox()
        repo = Path(spec['repo']).resolve()
        if any(inside(repo, Path(p).resolve()) for p in ['/tmp', '/var/tmp']):
            raise RuntimeError('Blind trial checkout %s is in shared temp, which its sandbox cannot read; '
                               'move the slot checkout' % repo)
    root = capsule / 'boundary'
    (root / 'gh-config').mkdir(parents=True, exist_ok=True)
    # Empty ZDOTDIR: worker zsh shells read no startup files. Seatbelt keeps it read-only.
    (root / 'shell').mkdir(exist_ok=True)
    (root / 'bin').mkdir(exist_ok=True)
    # The worker cannot create its slot runtime inside the denied runtime tree.
    slot_launch_dirs(spec, Path(spec['repo']).resolve(), [])[0].parent.parent.mkdir(
        parents=True, exist_ok=True)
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
    write_blind_pi_models(pi / 'models.json')
    # An unsandboxed proof worker keeps the operator's Claude home and keychain login.
    if uses_seatbelt(spec):
        prepare_blind_claude_home(spec, capsule)
    # Keep socket paths below sockaddr_un's macOS limit even for deep capsules.
    temporary = root / 'tmp'
    if not temporary.is_symlink():
        temporary.symlink_to(tempfile.mkdtemp(prefix='fs-blind-', dir='/private/tmp'))
    broker = worker_temp(capsule) / 'broker'
    broker.mkdir(mode=0o700, exist_ok=True)
    prepare_host_capture_lock()
    if broker.is_symlink() or broker.stat().st_uid != os.getuid() or broker.stat().st_mode & 0o077:
        raise RuntimeError('Blind worker broker directory is not private')
    # macOS refuses setuid exec under Seatbelt. A non-setuid, ad-hoc signed
    # system ps retains its CLI and sandbox, without a privileged helper. The
    # PATH entry is a wrapper that refuses environment output.
    (root / 'libexec').mkdir(exist_ok=True)
    ps = root / 'libexec/ps'
    shutil.copyfile('/bin/ps', ps)
    ps.chmod(0o700)
    subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', str(ps)],
                   check=True, capture_output=True)
    (root / 'bin/ps').unlink(missing_ok=True)
    (root / 'bin/ps').write_text(PS_WRAPPER.replace('REAL_PS', shlex.quote(str(ps))))
    (root / 'bin/ps').chmod(0o700)
    # Bare macOS mktemp ignores TMPDIR. Workers find this wrapper first on PATH.
    (root / 'bin/mktemp').write_text(MKTEMP_WRAPPER)
    (root / 'bin/mktemp').chmod(0o700)
    attempts = shlex.quote(str(root / 'attempts.log'))
    (root / 'bin/git').write_text(GIT_WRAPPER.replace('ATTEMPTS', attempts)
                                  .replace('GIT_WRAPPER_PATH', shlex.quote(str(root / 'bin/git'))))
    (root / 'bin/git').chmod(0o700)
    idb_venv = write_idb_wrapper(capsule)
    script = BOUNDARY_SCRIPT.replace('ATTEMPTS', attempts)
    for name in ['gh', 'deny']:
        (root / 'bin' / name).write_text(script)
        (root / 'bin' / name).chmod(0o700)
    # First on PATH, and what the launch exports as CAPTURE_HELPER_PATH.
    (root / 'bin/capture-helper').unlink(missing_ok=True)
    if capture_helper(spec):
        (root / 'bin/capture-helper').symlink_to(capture_helper(spec))
    if spec.get('proofBoundary'):
        freeze_proof_inputs(spec)
    # Preserve the endpoint across retained dispatch and task regeneration. Never
    # turn a configured slot/operator/gateway endpoint into an exemption.
    state_file = capsule / 'state.json'
    state = json.loads(state_file.read_text())
    network_ports = gateway_network_ports(spec)
    denied = network_ports | {22, 512, 513, 514}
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
    if uses_seatbelt(spec):
        readable = spec.get('hostReadableRoots', []) + ([idb_venv] if idb_venv else [])
        (root / 'sandbox.sb').write_text(sandbox_profile({**spec, 'hostReadableRoots': readable}, capsule,
                                                         live_tmux_sockets(), network_ports))
        checked = subprocess.run([SANDBOX, '-f', str(root / 'sandbox.sb'), '/usr/bin/true'], capture_output=True)
        if checked.returncode:
            raise RuntimeError(SANDBOX_REQUIRED + ': ' + checked.stderr.decode(errors='replace').strip())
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
    required = ['bin/gh', 'bin/deny'] + (['sandbox.sb'] if uses_seatbelt(spec) else [])
    if worker_boundary and not all((root / name).is_file() for name in required):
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


def ignored_moves(repo, keep, roots=None):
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


def prefetch_partial_clone(repo, snapshots, scratch_root):
    listed = git(repo, 'rev-list', '--objects', '--no-object-names', '--no-walk', '--missing=print', *snapshots)
    if b'\n?' not in b'\n' + listed.stdout:
        return
    scratch = Path(tempfile.mkdtemp(prefix='.blind-prefetch-', dir=scratch_root))
    try:
        # A checkout into scratch batches the fetch; the slot's index and files are untouched.
        (scratch / 'tree').mkdir()
        env = {**os.environ, 'GIT_INDEX_FILE': str(scratch / 'index')}
        deadline = time.monotonic() + PREFETCH_TIMEOUT_S
        for sha in snapshots:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired('read-tree', PREFETCH_TIMEOUT_S)
            subprocess.run(GIT + ['-C', str(repo), '--work-tree=' + str(scratch / 'tree'), 'read-tree',
                                  '-u', '--reset', sha], env=env, capture_output=True, check=True,
                           timeout=remaining)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        raise RuntimeError('Blind trial base objects are missing from this partial clone and could not be '
                           'fetched; fetch the base on the slot and retry') from None
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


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
    prefetch_partial_clone(repo, prefetch_targets, capsule.parent)
    capsule.mkdir(parents=True, mode=0o700)
    prepared, original = capsule / 'prepared.git', capsule / 'original.entry'
    original_directory = Path(git(repo, 'rev-parse', '--absolute-git-dir').stdout.decode().strip())
    state = {**spec, 'phase': 'preparing',
             'originalDirectory': str(original_directory),
             'originalHead': git(repo, 'rev-parse', 'HEAD').stdout.decode().strip(),
             'originalIsDirectory': (repo / '.git').is_dir(),
             'ignoredMoved': ignored_moves(repo, spec.get('keepIgnored', []))}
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
        result = {'isolate': isolate, 'boundary': boundary, 'verify': verify, 'probe': probe, 'claude-ready': claude_ready, 'restore': restore, 'park-ignored': park_ignored,
                  'trial-browser-start': start_trial_browser}[action](request)
    print(json.dumps(result))
