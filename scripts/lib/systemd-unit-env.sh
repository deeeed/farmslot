# Sourced by deploy-node.sh and its libs, never run on its own. Needs the deploy's `run`.

# Parses a systemd unit on the execution node and prints only the effective value of one
# [Service] Environment= key (last assignment wins, an empty Environment= resets; spacing
# around =, single or double quoting, backslash escapes, continuations and %% as systemd reads them). A key set in an
# EnvironmentFile= wins over Environment=, and a later file over an earlier one, as in systemd.exec(5). Nothing else in
# the unit crosses SSH or argv. A missing unit prints nothing; an unreadable one fails, and so does
# an EnvironmentFile= path this cannot resolve, rather than answering with a value systemd does not use.
# A missing required file fails only the token lookup, so a deploy that brings a token can still replace it.
SYSTEMD_UNIT_ENV_READER='import glob, os, re, sys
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
# Values of key[:-1] in an environment file, as systemd reads one: its quoting differs from
# Environment=, and % is literal there.
def file_values(text):
    found, state, name, value = [], "name", "", ""
    def push(trim):
        if name.strip() == key[:-1]:
            found.append(value.rstrip() if trim else value)
    for c in text.replace("\r\n", "\n") + "\n":
        if state == "comment":
            state = "comment-escape" if c == "\\" else "name" if c == "\n" else state
        elif state == "comment-escape":
            state = "comment"
        elif state == "name":
            if not name.strip() and c in "#;":
                state = "comment"
            elif c == "\n":
                name = ""
            elif c == "=":
                state, value = "start", ""
            else:
                name += c
        elif state == "escape":
            state = "value"
            value += "" if c == "\n" else c
        elif state == "single":
            if c == "\x27":
                state = "start"
            else:
                value += c
        elif state == "double":
            if c == "\"":
                state = "start"
            elif c == "\\":
                state = "double-escape"
            else:
                value += c
        elif state == "double-escape":
            state = "double"
            value += c if c in "\"\\`$" else "" if c == "\n" else "\\" + c
        elif c == "\n":
            push(state == "value")
            state, name = "name", ""
        elif c == "\\":
            state = "escape"
        elif state == "start" and c in "\"\x27":
            state = "double" if c == "\"" else "single"
        elif state == "value" or not c.isspace():
            state = "value"
            value += c
    return found
in_service = False
effective = ""
env_files = []
for line in lines:
    s = line.strip()
    if s.startswith("[") and s.endswith("]"):
        in_service = (s == "[Service]")
        continue
    name, eq, rest = s.partition("=")
    if not in_service or not eq or name.strip() not in ("Environment", "EnvironmentFile"):
        continue
    rest = rest.strip()
    if name.strip() == "EnvironmentFile":
        # An empty assignment resets the list; a leading - marks the file optional.
        if rest:
            env_files.append(rest)
        else:
            env_files = []
        continue
    if not rest:
        effective = ""
        continue
    for token in words(rest):
        if token.startswith(key):
            effective = token[len(key):]
# Each path may be a wildcard, whose files systemd reads in name order.
home = glob.escape(os.path.expanduser("~"))
for entry in env_files:
    pattern = entry[1:] if entry.startswith("-") else entry
    # Bracket and backslash patterns differ between this glob and the C one systemd uses.
    if re.search("%[^%h]|%$", pattern.replace("%%", "")) or re.search(r"[\[\\]", pattern):
        print("cannot resolve EnvironmentFile=" + entry, file=sys.stderr)
        sys.exit(1)
    matches = sorted(glob.glob(re.sub("%[%h]", lambda m: "%" if m[0] == "%%" else home, pattern)))
    # systemd does not start the unit without a required file, so an inline token is no answer.
    if not matches and pattern == entry and key == "FARMSLOT_NODE_TOKEN=":
        print("EnvironmentFile=" + entry + " is missing; pass --node-token-file", file=sys.stderr)
        sys.exit(1)
    for env_file in matches:
        with open(env_file, encoding="utf-8", errors="replace") as fh:
            effective = (file_values(fh.read()) or [effective])[-1]
if effective:
    sys.stdout.write(effective)
'

# systemd_unit_env_value <unit path> <KEY>
systemd_unit_env_value() {
  run "python3 -c $(printf '%q' "$SYSTEMD_UNIT_ENV_READER") $(printf '%q' "$2") $(printf '%q' "$1")"
}
