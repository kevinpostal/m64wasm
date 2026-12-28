"""One source/variant per record. Rebuild records from raw adapter output at check time."""

from importlib import import_module
import json
from pathlib import Path

from inventory import digest, git, load, MANIFEST


# Only admitted adapters run. Other obligations remain visible in the final summary.
ADAPTERS = {'web': 'istanbul', 'native': 'clang18'}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate(path, record, source, lane):
    metrics = {'lines', 'functions', 'branches'}
    if lane == 'web':
        metrics.add('statements')
    require(isinstance(record, dict) and record.keys() == metrics | {'na'},
            f'{path}: expected {sorted(metrics)} and na')
    na = record['na']
    require(isinstance(na, dict) and na.keys() == {m for m in metrics if not record[m]},
            f'{path}: missing or conflicting zero-site evidence')
    # Istanbul reports UTF-16 offsets; native debuginfo columns are byte offsets.
    text = source.read_bytes().split(b'\n')
    widths = ([len(line.decode().encode('utf-16-le')) // 2 for line in text]
              if lane == 'web' else list(map(len, text)))
    for metric in metrics:
        points = record[metric]
        context = f'{path}: {metric}'
        require(isinstance(points, list), f'{context}: expected point array')
        if not points:
            require(isinstance(na[metric], str) and na[metric].strip(),
                    f'{context}: need static evidence for N/A')
        seen = set()
        for point in points:
            require(isinstance(point, list) and len(point) == 6, f'{context}: invalid point')
            line, col, end, stop, tag, hits = point
            require(all(type(n) is int and n >= 0 for n in (line, col, end, stop, hits))
                    and 1 <= line <= end <= len(widths) and (line, col) <= (end, stop)
                    and col <= widths[line - 1] and stop <= widths[end - 1]
                    and isinstance(tag, str) and tag.strip(), f'{context}: invalid span or count {point}')
            key = tuple(point[:-1])
            require(key not in seen, f'{context}: duplicate point {key}')
            seen.add(key)


def identity(root):
    return {'revision': git(root, 'rev-parse', 'HEAD').strip(), 'inventory': digest(root / MANIFEST)}


def paths_for(entries, lane):
    variant = ADAPTERS[lane]
    return sorted(p for p, row in entries.items() if variant in row['lanes'].get(lane, []))


def normalize(root, out, entries, lane, revision, adapter):
    paths = paths_for(entries, lane)
    raw = adapter.normalize(root, out, paths)
    require(isinstance(raw, dict) and set(paths) == raw.keys() and raw,
            f'{lane}: unexpected or missing instrumented sources')
    records = {}
    for path, data in raw.items():
        validate(path, data, root / path, lane)
        records[path] = {'sha256': digest(root / path), 'metrics': data}
    return {**revision, 'lane': lane, 'variant': ADAPTERS[lane], 'sources': records}


def collect(root: Path, directory: Path, entries, lane):
    out = directory / lane
    out.mkdir(parents=True, exist_ok=False)
    adapter = import_module(lane)
    revision = identity(root)
    paths = paths_for(entries, lane)
    before = {path: digest(root / path) for path in paths}
    adapter.collect(root, out, paths)
    result = normalize(root, out, entries, lane, revision, adapter)
    require(identity(root) == revision and all(result['sources'][p]['sha256'] == before[p] for p in paths),
            f'{lane}: tree changed during collection')
    (out / 'normalized.json').write_text(json.dumps(result, allow_nan=False) + '\n')


def verify(root, directory, entries, lane, revision):
    out = directory / lane
    report = load(out / 'normalized.json')
    expected = normalize(root, out, entries, lane, revision, import_module(lane))
    # JSON equality, unlike Python equality, distinguishes booleans from integers.
    require(json.dumps(report, sort_keys=True, allow_nan=False) == json.dumps(expected, sort_keys=True),
            f'{lane}: stale source, revision, mapping or counts')
    return expected['sources']
