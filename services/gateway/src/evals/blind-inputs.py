"""Inspect worker-facing task files without returning their contents."""
import json
from pathlib import Path, PurePosixPath
import sys

request = json.loads(sys.argv[1])
root = Path(request['root'])
markers = [value.lower() for value in request['markers'] if value]
blocked = {'experiment-manifest.json', 'reference-pr.json', 'reference-context.json',
           'reference-diff.txt', 'reference.result-package.json', 'eval-source.json'}


def audit(path):
    relative = str(path.relative_to(root))
    if path.is_symlink():
        raise RuntimeError('A worker input is a symbolic link: ' + relative)
    if not path.is_file():
        return 0
    if path.name in blocked or any(marker in relative.lower() for marker in markers):
        raise RuntimeError('Reference material is named in worker inputs: ' + relative)
    if path.name == '.npmrc' or path.name == '.env' or path.name.startswith('.env.'):
        raise RuntimeError('Unexpected local environment file in worker inputs: ' + relative)
    if path.suffix.lower() in {'.md', '.json', '.txt', '.diff', '.patch', '.yaml', '.yml', '.sh', '.js', '.ts'} or path.name in {'mark', 'mark-cli'}:
        text = path.read_text().lower()
        if any(marker in text for marker in markers):
            raise RuntimeError('Reference material is present in worker inputs: ' + relative)
    return 1


def candidates():
    include_roots = request.get('include_roots')
    if include_roots is None:
        yield from root.rglob('*')
        return
    for value in include_roots:
        relative = PurePosixPath(value if isinstance(value, str) else '')
        if not relative.parts or relative.is_absolute() or '..' in relative.parts:
            raise RuntimeError('Worker input roots must be relative paths inside the task: ' + str(value))
        entry = root / relative
        # A linked input root is rejected before it can be followed.
        if entry.is_symlink() or not entry.exists() or entry.is_file():
            yield entry
        elif entry.is_dir():
            yield from entry.rglob('*')


count = 0
for path in candidates():
    if path.is_symlink() or path.exists():
        count += audit(path)
print(json.dumps({'clean': True, 'files': count}))
