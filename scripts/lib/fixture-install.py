"""Install rendered fixtures into a slot checkout as one batch (sync-fixtures.sh, fixture-push.ts).

  pack <manifest>                    tar the planned fixtures ("<dst>\\t<staged file>" lines) to stdout
  install <repo> <count> [<label> [<parts>]]
                                     install that stream, on the machine that holds the checkout; with
                                     <parts>, a directory below <repo>, read it from the files there
                                     and remove them

A manifest line with a third field "directory" is part of a directory fixture. It is installed the
way `rsync -a` does: modes and symlinks are kept, and it is not reported or hidden from `git status`.
A fourth field is its octal mode, for a directory whose staged copy had to stay writable.

Pushed syncs of one checkout install in the order of their <parts> names: an installer removes the
older parts, and one whose own parts are gone installs nothing.

Every destination is checked before the first write. A private fixture (no group or other access)
replaces the destination and is never readable by others, not even while it is written. The rest are
written the way `cp` does: an existing file keeps its mode, and a `.sh` becomes executable.
"""

import fcntl
import io
import os
import shutil
import subprocess
import sys
import tarfile


DIRECTORY_FIXTURE = "FARMSLOT.directory"


def planned(manifest):
    with open(manifest, encoding="utf-8") as lines:
        for line in lines:
            dst, _, rest = line.rstrip("\n").partition("\t")
            staged, kind, mode = (rest.split("\t") + ["", ""])[:3]
            if dst:
                yield dst, staged, kind == "directory", mode


def pack(manifest):
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|", format=tarfile.PAX_FORMAT) as archive:
        for dst, staged, directory, mode in planned(manifest):
            if directory:
                entry = archive.gettarinfo(staged, dst)
                entry.pax_headers = {DIRECTORY_FIXTURE: "1"}
                if mode:
                    entry.mode = int(mode, 8)
                if entry.isreg():
                    with open(staged, "rb") as source:
                        archive.addfile(entry, source)
                else:
                    archive.addfile(entry)
                continue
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


def assert_inside(repo, root, dst, replaces=False):
    """Refuse a destination that leaves the checkout by `..` or through a symlink it follows."""
    target = f"{root}/{dst}"
    if not within(os.path.normpath(root), os.path.normpath(target)):
        fail(f"Fixture destination escapes checkout {repo}: {target}")
    parent = os.path.dirname(target)
    while not os.path.lexists(parent):
        parent = os.path.dirname(parent)
    if not within(repo, os.path.realpath(parent)):
        fail(f"Fixture destination parent escapes checkout {repo}: {target}")
    if not replaces and os.path.islink(target) and not within(repo, os.path.realpath(target)):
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


def write_directory_entry(target, entry, content):
    """One path of a directory fixture. A file or link already there is replaced, never followed."""
    if entry.isdir():
        os.makedirs(target, exist_ok=True)
        # Open to this installer until everything below it is written.
        os.chmod(target, (entry.mode & 0o777) | 0o700)
        return
    os.makedirs(os.path.dirname(target), exist_ok=True)
    if os.path.lexists(target):
        os.unlink(target)
    if entry.issym():
        os.symlink(entry.linkname, target)
        return
    with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as out:
        os.fchmod(out.fileno(), entry.mode & 0o777)
        out.write(content)
    os.utime(target, (entry.mtime, entry.mtime))


def remove_parts(parts):
    """Remove the parts of this sync; its directory goes with the last one."""
    parent = os.path.dirname(parts)
    shutil.rmtree(parts, ignore_errors=True)
    if os.path.isdir(parent) and not os.listdir(parent):
        os.rmdir(parent)


def supersede_older(parts):
    """Under the checkout lock: shut out every sync that started before this one."""
    if not os.path.isdir(parts):
        fail("A newer fixture sync replaced this one; nothing was installed")
    parent, own = os.path.split(parts)
    for name in os.listdir(parent):
        if name < own:
            shutil.rmtree(os.path.join(parent, name))


def opened(parts):
    if not parts:
        return tarfile.open(fileobj=sys.stdin.buffer, mode="r|")
    held = b""
    for name in sorted(os.listdir(parts)):
        with open(os.path.join(parts, name), "rb") as part:
            held += part.read()
    return tarfile.open(fileobj=io.BytesIO(held), mode="r:*")


def git(root, args, **options):
    return subprocess.run(
        ["git", "--literal-pathspecs", "-C", root, *args], capture_output=True, check=False, **options
    )


def mark_tracked(root, destinations):
    """Hide fixtures laid over tracked files from the worker's `git status`; returns those files."""
    paths = {os.path.normpath(dst.lstrip("/")): dst for dst in destinations}
    if not paths:
        return []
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


def install(root, count, label, parts):
    if not os.path.isdir(root):
        fail(f"Slot checkout {root} does not exist")
    repo = os.path.realpath(root)
    # An installer whose gateway lost sight of it may still be writing: wait for it to end.
    # The lock goes with this process.
    fcntl.flock(os.open(repo, os.O_RDONLY), fcntl.LOCK_EX)
    if parts:
        supersede_older(parts)
    with opened(parts) as archive:
        entries = [(entry, archive.extractfile(entry).read() if entry.isreg() else b"") for entry in archive]
    fixtures = [
        (entry.name, entry.mode, content, entry if DIRECTORY_FIXTURE in entry.pax_headers else None)
        for entry, content in entries
    ]
    # A stream cut between two entries still reads as a complete archive.
    if len(fixtures) != count:
        fail(f"Fixture stream holds {len(fixtures)} of {count} files; nothing was installed")
    for dst, _, _, directory in fixtures:
        assert_inside(repo, root, dst, replaces=directory and not directory.isdir())
    for dst, mode, content, directory in fixtures:
        # A symlink installed a moment ago may be this entry's parent.
        assert_inside(repo, root, dst, replaces=directory and not directory.isdir())
        if directory:
            write_directory_entry(f"{root}/{dst}", directory, content)
        else:
            write(f"{root}/{dst}", mode, content)
    # Last, so that no directory is closed to the entries below it.
    for dst, mode, _, directory in reversed(fixtures):
        if directory and directory.isdir():
            os.chmod(f"{root}/{dst}", mode & 0o777)
    templates = [dst for dst, _, _, directory in fixtures if not directory]
    where = f" on {label}" if label else ""
    for dst in mark_tracked(root, templates):
        print(
            f"  [WARN] forced fixture patch onto tracked upstream file '{dst}'{where}"
            " — visible to worker, reset by next prepare.",
            file=sys.stderr,
        )
    for dst in templates:
        print(f"  [OK] {dst}")


for stream in (sys.stdout, sys.stderr):
    stream.reconfigure(encoding="utf-8", errors="backslashreplace")
if sys.argv[1] == "pack":
    pack(sys.argv[2])
else:
    label, parts = (sys.argv[4:6] + ["", ""])[:2]
    try:
        install(sys.argv[2], int(sys.argv[3]), label, parts)
    finally:
        if parts:
            remove_parts(parts)
