"""The index, never a module loader or a build graph, defines the file universe."""

from collections import Counter
import hashlib
import json
from pathlib import Path
import subprocess


MANIFEST = 'tools/coverage/sources.json'
CLASSES = {'production', 'declaration', 'documentation', 'data', 'build', 'test', 'generated'}
LANES = {'web', 'native', 'isa', 'shader', 'rust', 'php', 'scripts'}


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def unique(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ValueError(f'duplicate key: {name}')
        result[name] = value
    return result


def load(path):
    return json.loads(path.read_bytes(), object_pairs_hook=unique)


def git(root, *args):
    return subprocess.check_output(['git', *args], cwd=root).decode('utf-8')


def inventory(root: Path, proposed=False):
    args = ['--cached', '--others', '--exclude-standard'] if proposed else []
    tracked = git(root, 'ls-files', '-z', *args).split('\0')[:-1]
    if len(set(tracked)) != len(tracked):
        raise ValueError('unmerged index')
    entries = load(root / MANIFEST)
    if not isinstance(entries, dict):
        raise ValueError('expected path-keyed inventory')
    errors = [f'{p}: unclassified (unmeasured)' for p in sorted(set(tracked) - entries.keys())]
    errors.extend(f'{p}: stale classification' for p in sorted(entries.keys() - set(tracked)))
    counts = Counter()
    for path in tracked:
        if path not in entries:
            continue
        row = entries[path]
        kind = row['class']
        lanes = row['lanes']
        if (kind not in CLASSES or not isinstance(row['evidence'], str) or not row['evidence'].strip()
                or not isinstance(lanes, dict) or not lanes.keys() <= LANES
                or bool(lanes) != (kind == 'production')):
            errors.append(f'{path}: invalid class, ownership or evidence')
            continue
        for lane, variants in lanes.items():
            if (not isinstance(variants, list) or not variants or len(set(variants)) != len(variants)
                    or not all(isinstance(v, str) and v.strip() for v in variants)):
                errors.append(f'{path}: invalid {lane} variants')
        file = root / path
        if not file.is_file() or file.is_symlink():
            errors.append(f'{path}: missing or indirect source')
        elif kind not in ('production', 'test') and row.get('sha256') != digest(file):
            errors.append(f'{path}: reclassify changed non-production file')
        counts[kind] += 1
    if not counts['production']:
        errors.append('no production entries')
    print(f'{len(tracked)} tracked paths:', dict(sorted(counts.items())))
    return entries, errors
