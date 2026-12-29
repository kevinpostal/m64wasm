"""One source/variant per record. Rebuild records from raw adapter output at check time."""

from importlib import import_module
import json
from pathlib import Path

from inventory import digest, git, load, MANIFEST


# Only admitted adapters run. Other obligations remain visible in the final summary.
ADAPTERS = {
    'web': ('istanbul', 'emscripten-inline'),
    'native': ('clang18', 'clang18-gles', 'clang18-thr', 'clang18-gles-thr',
               'pure-interpreter', 'cached-interpreter', 'cxd4-portable',
               'clang18-linux-x86-64-sse2', 'clang18-linux-i686'),
    'isa': ('armv7-neon-elf', 'armv7-neon-macho', 'armv7-thumb-neon-elf', 'armv7-thumb-neon-macho',
            'win64-nasm', 'win64-masm', 'x86-fastcall-bytes', 'amd64-sysv-bytes', 'amd64-sysv-inline'),
    'php': ('xdebug',),
    'rust': ('llvm-branch',),
    'scripts': ('python2', 'shell'),
    'shader': ('gles300', 'vulkan-clear', 'vulkan-vi', 'vulkan-vi-fetch-bug', 'vulkan-upscale'),
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate(path, record, source, lane):
    metrics = {'lines', 'functions', 'branches'}
    if lane in ('web', 'shader'):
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


def variants(root, directory, entries, lane):
    for variant in ADAPTERS[lane]:
        paths = sorted(p for p, row in entries.items() if variant in row['lanes'].get(lane, []))
        require(paths, f'{lane}: empty variant {variant}')
        out = directory / lane
        if len(ADAPTERS[lane]) > 1:
            yield variant, (root, out / variant, paths, variant)
        else:
            yield variant, (root, out, paths)


def normalize(args, lane, variant, revision, adapter):
    root, out, paths = args[:3]
    raw = adapter.normalize(*args)
    require(isinstance(raw, dict) and set(paths) == raw.keys() and raw,
            f'{lane}: unexpected or missing instrumented sources')
    records = {}
    for path, data in raw.items():
        if isinstance(data, dict) and data.keys() == {'unmeasured'}:
            require(isinstance(data['unmeasured'], str) and data['unmeasured'].strip(),
                    f'{path}: missing reason for incomplete mapping')
        else:
            validate(path, data, root / path, lane)
        records[path] = {'sha256': digest(root / path), 'metrics': data}
    return {**revision, 'lane': lane, 'variant': variant, 'sources': records}


def collect(root: Path, directory: Path, entries, lane):
    (directory / lane).mkdir(parents=True, exist_ok=False)
    adapter = import_module(lane)
    revision = identity(root)
    for variant, args in variants(root, directory, entries, lane):
        out, paths = args[1:3]
        if out != directory / lane:
            out.mkdir()
        before = {path: digest(root / path) for path in paths}
        adapter.collect(*args)
        result = normalize(args, lane, variant, revision, adapter)
        require(identity(root) == revision and all(result['sources'][p]['sha256'] == before[p] for p in paths),
                f'{lane}: tree changed during collection')
        with (out / 'normalized.json').open('w') as output:
            json.dump(result, output, allow_nan=False)


def verify(root, directory, entries, lane, revision):
    reports = {}
    for variant, args in variants(root, directory, entries, lane):
        report = load(args[1] / 'normalized.json')
        expected = normalize(args, lane, variant, revision, import_module(lane))
        # JSON equality, unlike Python equality, distinguishes booleans from integers.
        require(json.dumps(report, sort_keys=True, allow_nan=False) == json.dumps(expected, sort_keys=True),
                f'{lane}: stale source, revision, mapping or counts')
        reports[variant] = expected['sources']
    return reports
