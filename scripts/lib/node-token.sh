# Sourced by deploy-node.sh, never run on its own. Where an update finds the node
# token when no --node-token-file was given. Needs the deploy's `run`, REMOTE_OS,
# REMOTE_HOME, REMOTE_DIR, TARGET_HOME, PLIST_NAME and UNIT_NAME. A token is only ever captured
# into a variable, never printed by these functions.
source "$(dirname "${BASH_SOURCE[0]}")/systemd-unit-env.sh"

# The .env in or above the install dir whose FARMSLOT_NODE_TOKEN the node uses,
# if any. A line-for-line port of the node's reading
# (services/node/src/gateway-credential.ts readEnvFile and nonEmpty): trim the
# line, skip blanks and comments, drop a literal "export " prefix, split at the
# first "=", trim key and value, strip one pair of matching quotes, let a later
# line win, and take the value only when it is not blank. The value is never printed.
NODE_ENV_TOKEN_READER='import os, re, sys
# JavaScript String.prototype.trim: whitespace, line terminators and U+FEFF.
JS_SPACE = "[\t\n\x0b\x0c\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"
def trim(text):
    return re.sub("^" + JS_SPACE + "+|" + JS_SPACE + "+$", "", text)
d = os.path.abspath(sys.argv[1])
while True:
    f = os.path.join(d, ".env")
    if os.path.exists(f):
        try:
            text = open(f, encoding="utf-8", errors="replace").read()
        except OSError as error:
            # The node reads this file too, and would fail on it at startup.
            print(f"cannot read {f}: {error.strerror}", file=sys.stderr)
            sys.exit(3)
        values = {}
        for raw in text.split("\n"):
            line = trim(raw)
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = trim(line[len("export "):])
            eq = line.find("=")
            if eq <= 0:
                continue
            key, value = trim(line[:eq]), trim(line[eq + 1:])
            if (value.startswith("\"") and value.endswith("\"")) or (
                value.startswith("\x27") and value.endswith("\x27")
            ):
                value = value[1:-1]
            values[key] = value
        if trim(values.get("FARMSLOT_NODE_TOKEN", "")):
            print(f)
            break
    parent = os.path.dirname(d)
    if parent == d:
        break
    d = parent'
# Fails when a .env the node would read cannot be read: the node would fail on it too.
node_env_token_file() {
  run "python3 -c $(printf '%q' "$NODE_ENV_TOKEN_READER") $(printf '%q' "$REMOTE_DIR")"
}

# The FARMSLOT_NODE_TOKEN the target's existing service definition carries, if any:
# the launchd plist on macOS, elsewhere the systemd unit (its effective assignment, whether in
# its EnvironmentFile= or inline as older deploys wrote it).
service_definition_node_token() {
  if [[ "$REMOTE_OS" == Darwin ]]; then
    local plist key
    plist=$(printf '%q' "$REMOTE_HOME/Library/LaunchAgents/${PLIST_NAME}.plist")
    key=EnvironmentVariables.FARMSLOT_NODE_TOKEN
    if run "test -f $plist" && run "/usr/bin/plutil -extract $key raw -o /dev/null $plist" 2>/dev/null; then
      run "/usr/bin/plutil -extract $key raw -o - $plist"
    fi
  else
    systemd_unit_env_value "$REMOTE_HOME/.config/systemd/user/${UNIT_NAME}.service" FARMSLOT_NODE_TOKEN
  fi
}

# The private file a systemd unit reads the token from. `systemctl cat` and `systemctl show`
# print a unit's Environment= lines, so the token never goes into the unit itself.
systemd_node_token_file() { printf '%s/node-token.env' "$TARGET_HOME"; }

# write_systemd_node_token_file <token>: writes that file, 0600 from its first byte, replacing it atomically.
write_systemd_node_token_file() {
  local file dir
  file=$(printf '%q' "$(systemd_node_token_file)")
  dir=$(printf '%q' "$TARGET_HOME")
  # Quoted for an environment file: only these four characters are escaped, and % is literal.
  # The token crosses on stdin, never in an argument list.
  printf 'FARMSLOT_NODE_TOKEN="%s"\n' "$(printf '%s' "$1" | sed 's/[\\"`$]/\\&/g')" |
    run "(umask 077; mkdir -p $dir && private_tmp=\$(mktemp $file.tmp.XXXXXX) && trap 'rm -f \"\$private_tmp\"' EXIT && cat > \"\$private_tmp\" && chmod 600 \"\$private_tmp\" && mv \"\$private_tmp\" $file && trap - EXIT)"
}
