"""Install rendered fixtures into a slot checkout as one batch (sync-fixtures.sh).

  pack <manifest>                    tar the planned fixtures ("<dst>\\t<staged file>" lines) to stdout
  install <repo> <count> [<label>]   install that stream, on the machine that holds the checkout

Every destination is checked before the first write. A private fixture (no group or other access)
replaces the destination and is never readable by others, not even while it is written. The rest are
written the way `cp` does: an existing file keeps its mode, and a `.sh` becomes executable.
"""

import io
import os
import subprocess
import sys
import tarfile


def planned(manifest):
    with open(manifest, encoding="utf-8") as lines:
        for line in lines:
            dst, _, staged = line.rstrip("\n").partition("\t")
            if dst:
                yield dst, staged


def pack(manifest):
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|", format=tarfile.PAX_FORMAT) as archive:
        for dst, staged in planned(manifest):
            with open(staged, "rb") as source:
                content = source.read()
                entry = tarfile.TarInfo(dst)
                entry.mode = os.fstat(source.fileno()).st_mode & 0o777
            entry.size = len(content)
            archive.addfile(entry, io.BytesIO(content))


def fail(message):
    print(f"[FAIL] {message}", file=sys.stderr)
    sys.exit(1)


def within(repo, target):
    return target == repo or target.startswith(repo + os.sep)


def assert_inside(repo, root, dst):
    """Refuse a destination that leaves the checkout by `..` or through a symlink."""
    target = f"{root}/{dst}"
    if not within(os.path.normpath(root), os.path.normpath(target)):
        fail(f"Fixture destination escapes checkout {repo}: {target}")
    parent = os.path.dirname(target)
    while not os.path.lexists(parent):
        parent = os.path.dirname(parent)
    if not within(repo, os.path.realpath(parent)):
        fail(f"Fixture destination parent escapes checkout {repo}: {target}")
    if os.path.islink(target) and not within(repo, os.path.realpath(target)):
        fail(f"Fixture destination symlink escapes checkout {repo}: {target}")


def write(target, mode, content):
    os.makedirs(os.path.dirname(target), exist_ok=True)
    script = target.endswith(".sh")
    if mode & 0o077 == 0:
        if os.path.lexists(target):
            os.unlink(target)
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        with os.fdopen(os.open(target, flags, 0o600), "wb") as out:
            os.fchmod(out.fileno(), 0o700 if script else 0o600)
            out.write(content)
        return
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    with os.fdopen(os.open(target, flags, mode), "wb") as out:
        out.write(content)
        if script:
            umask = os.umask(0)
            os.umask(umask)
            os.fchmod(out.fileno(), os.fstat(out.fileno()).st_mode & 0o7777 | (0o111 & ~umask))


def git(root, args, **options):
    return subprocess.run(
        ["git", "--literal-pathspecs", "-C", root, *args], capture_output=True, check=False, **options
    )


def mark_tracked(root, destinations):
    """Hide fixtures laid over tracked files from the worker's `git status`; returns those files."""
    paths = {os.path.normpath(dst.lstrip("/")): dst for dst in destinations}
    listed = git(root, ["ls-files", "-z", "--", *paths])
    if listed.returncode != 0:
        # A checkout outside git tracks nothing; any other failure is not "untracked".
        if git(root, ["rev-parse", "--is-inside-work-tree"]).returncode != 0:
            return []
        fail(f"Could not list tracked fixtures in {root}: {os.fsdecode(listed.stderr).strip()}")
    tracked = [path for path in os.fsdecode(listed.stdout).split("\0") if path in paths]
    if not tracked:
        return []
    marked = git(
        root,
        ["update-index", "--skip-worktree", "-z", "--stdin"],
        input=os.fsencode("\0".join(tracked) + "\0"),
    )
    if marked.returncode != 0:
        names = ", ".join(tracked)
        fail(f"Could not set skip-worktree on {names} in {root}: {os.fsdecode(marked.stderr).strip()}")
    return [paths[path] for path in tracked]


def install(root, count, label):
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
        fixtures = [(entry.name, entry.mode, archive.extractfile(entry).read()) for entry in archive]
    # A stream cut between two entries still reads as a complete archive.
    if len(fixtures) != count:
        fail(f"Fixture stream holds {len(fixtures)} of {count} files; nothing was installed")
    if not os.path.isdir(root):
        fail(f"Slot checkout {root} does not exist")
    repo = os.path.realpath(root)
    for dst, _, _ in fixtures:
        assert_inside(repo, root, dst)
    for dst, mode, content in fixtures:
        write(f"{root}/{dst}", mode, content)
    where = f" on {label}" if label else ""
    for dst in mark_tracked(root, [dst for dst, _, _ in fixtures]):
        print(
            f"  [WARN] forced fixture patch onto tracked upstream file '{dst}'{where}"
            " — visible to worker, reset by next prepare.",
            file=sys.stderr,
        )
    for dst, _, _ in fixtures:
        print(f"  [OK] {dst}")


for stream in (sys.stdout, sys.stderr):
    stream.reconfigure(encoding="utf-8", errors="backslashreplace")
if sys.argv[1] == "pack":
    pack(sys.argv[2])
else:
    install(sys.argv[2], int(sys.argv[3]), sys.argv[4] if len(sys.argv) > 4 else "")
