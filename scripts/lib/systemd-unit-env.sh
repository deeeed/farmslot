# Sourced by deploy-node.sh and its libs, never run on its own. Needs the deploy's `run`.

# Parses a systemd unit on the execution node and prints only the effective value of one
# [Service] Environment= key (last assignment wins, an empty Environment= resets, quoting,
# backslash escapes, continuations and %% handled as systemd does). Nothing else in the
# unit crosses SSH or argv. A missing unit prints nothing; an unreadable one fails.
SYSTEMD_UNIT_ENV_READER='import os, sys
key = sys.argv[1] + "="
path = sys.argv[2]
if not os.path.lexists(path):
    sys.exit(0)
if not os.path.isfile(path):
    print("not a regular file", file=sys.stderr)
    sys.exit(1)
with open(path, encoding="utf-8", errors="replace") as fh:
    raw_lines = fh.read().splitlines()
# Join systemd backslash line continuations within [Service].
lines = []
buf = ""
for raw in raw_lines:
    stripped = raw.lstrip()
    if not buf and (not stripped or stripped.startswith("#") or stripped.startswith(";")):
        continue
    if raw.endswith("\\"):
        buf += raw[:-1]
    else:
        lines.append(buf + raw)
        buf = ""
if buf:
    lines.append(buf)
in_service = False
effective = ""
for line in lines:
    s = line.strip()
    if s.startswith("[") and s.endswith("]"):
        in_service = (s == "[Service]")
        continue
    if not in_service or not s.startswith("Environment="):
        continue
    rest = s[len("Environment="):].strip()
    if not rest:
        effective = ""
        continue
    i = 0
    n = len(rest)
    while i < n:
        while i < n and rest[i].isspace():
            i += 1
        if i >= n:
            break
        if rest[i] == "\"":
            i += 1
            tok = []
            while i < n and rest[i] != "\"":
                if rest[i] == "\\" and i + 1 < n and rest[i + 1] in ("\\", "\""):
                    tok.append(rest[i + 1])
                    i += 2
                elif rest[i] == "%" and i + 1 < n and rest[i + 1] == "%":
                    tok.append("%")
                    i += 2
                else:
                    tok.append(rest[i])
                    i += 1
            if i < n and rest[i] == "\"":
                i += 1
            token = "".join(tok)
        else:
            tok = []
            while i < n and not rest[i].isspace():
                if rest[i] == "%" and i + 1 < n and rest[i + 1] == "%":
                    tok.append("%")
                    i += 2
                else:
                    tok.append(rest[i])
                    i += 1
            token = "".join(tok)
        if token.startswith(key):
            effective = token[len(key):]
if effective:
    sys.stdout.write(effective)
'

# systemd_unit_env_value <unit path> <KEY>
systemd_unit_env_value() {
  run "python3 -c $(printf '%q' "$SYSTEMD_UNIT_ENV_READER") $(printf '%q' "$2") $(printf '%q' "$1")"
}
