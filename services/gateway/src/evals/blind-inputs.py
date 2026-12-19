"""Inspect worker-facing task files without returning their contents."""
import json
import re
from pathlib import Path, PurePosixPath
import sys

request = json.loads(sys.argv[1])
root = Path(request['root'])
markers = [value.lower() for value in request['markers'] if value]
# A purely numeric marker (a bare PR id) matches only as a whole token, so hex digests never match it.
tokens = [re.compile('(?<![0-9a-z])' + value + '(?![0-9a-z])') for value in markers if value.isdigit()]
markers = [value for value in markers if not value.isdigit()]


def contains_marker(text):
    return any(marker in text for marker in markers) or any(token.search(text) for token in tokens)

blocked = {'experiment-manifest.json', 'reference-pr.json', 'reference-context.json',
           'reference-diff.txt', 'reference.result-package.json', 'eval-source.json'}
# Worker output the gateway keeps apart from its own inputs: these may cite what the worker inspected.
worker_outputs = request.get('worker_outputs') or {}
output_roots = []
for value in worker_outputs.get('roots', []):
    relative = PurePosixPath(value if isinstance(value, str) else '')
    if not relative.parts or relative.is_absolute() or '..' in relative.parts:
        raise RuntimeError('Worker output roots must be relative paths inside the task: ' + str(value))
    output_roots.append(relative.parts)
output_suffix = worker_outputs.get('suffix') or None
count = 0
for path in root.rglob('*'):
    relative = str(path.relative_to(root))
    if path.is_symlink():
        raise RuntimeError('A worker input is a symbolic link: ' + relative)
    if not path.is_file():
        continue
    parts = PurePosixPath(relative).parts
    if (output_suffix and path.name.endswith(output_suffix)) or any(parts[:len(prefix)] == prefix for prefix in output_roots):
        continue
    if path.name in blocked or contains_marker(relative.lower()):
        raise RuntimeError('Reference material is named in worker inputs: ' + relative)
    if path.name == '.npmrc' or path.name == '.env' or path.name.startswith('.env.'):
        raise RuntimeError('Unexpected local environment file in worker inputs: ' + relative)
    if path.suffix.lower() in {'.md', '.json', '.txt', '.diff', '.patch', '.yaml', '.yml', '.sh', '.js', '.ts'} or path.name in {'mark', 'mark-cli'}:
        text = path.read_text().lower()
        if contains_marker(text):
            raise RuntimeError('Reference material is present in worker inputs: ' + relative)
    count += 1
print(json.dumps({'clean': True, 'files': count}))
