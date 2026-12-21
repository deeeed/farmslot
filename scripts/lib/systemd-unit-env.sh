# Sourced by deploy-node.sh and its libs, never run on its own. Needs the deploy's `run`.

# Parses a systemd unit on the execution node and prints only the effective value of one
# [Service] Environment= key (last assignment wins, an empty Environment= resets; spacing
# around =, single or double quoting, backslash escapes, continuations and %% as systemd reads them). Nothing else in the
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
# Words as systemd splits an Environment= value: whitespace outside quotes ends a
# word, single or double quotes group, backslash escapes apply, then %% is a literal %.
ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "f": "\f", "v": "\v", "s": " "}
def words(rest):
    out, word, quote, started, i = [], [], None, False, 0
    while i < len(rest):
        c = rest[i]
        if c == "\\" and i + 1 < len(rest):
            word.append(ESCAPES.get(rest[i + 1], rest[i + 1]))
            started, i = True, i + 2
            continue
        if quote:
            if c == quote:
                quote = None
            else:
                word.append(c)
        elif c in ("\"", "\x27"):
            quote, started = c, True
        elif c.isspace():
            if started:
                out.append("".join(word))
            word, started = [], False
        else:
            word.append(c)
            started = True
        i += 1
    if started:
        out.append("".join(word))
    return [w.replace("%%", "%") for w in out]
in_service = False
effective = ""
for line in lines:
    s = line.strip()
    if s.startswith("[") and s.endswith("]"):
        in_service = (s == "[Service]")
        continue
    name, eq, rest = s.partition("=")
    if not in_service or not eq or name.strip() != "Environment":
        continue
    rest = rest.strip()
    if not rest:
        effective = ""
        continue
    for token in words(rest):
        if token.startswith(key):
            effective = token[len(key):]
if effective:
    sys.stdout.write(effective)
'

# systemd_unit_env_value <unit path> <KEY>
systemd_unit_env_value() {
  run "python3 -c $(printf '%q' "$SYSTEMD_UNIT_ENV_READER") $(printf '%q' "$2") $(printf '%q' "$1")"
}
