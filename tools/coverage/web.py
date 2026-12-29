"""Collect isolated Node units and reconcile Istanbul counters without Node on the checker."""

import hashlib
import json
from pathlib import Path
import re
import subprocess


MAPS = {'s': 'statementMap', 'f': 'fnMap', 'b': 'branchMap'}


def _tests(root):
    tests = ['m64-webui/test/netplay.test.js', 'm64-webui/test/netplay-transports.test.js']
    for folder in ('m64-webui/test', 'm64-webui/server/netplay'):
        tests.extend(sorted(str(p.relative_to(root)) for p in (root / folder).glob('*.unit.test.js')))
    return tests


# These macros have no arguments and contain one plain JS call. A new form
# needs a real source map; never silently skip it or infer a span from glue.
INLINE = re.compile(r'\bEM_ASM\(\s*(?P<text>\w+(?:\.\w+)+\(\);)\s*\);', re.ASCII)
EMBED = re.compile(r'\b(?:EM_ASM|EM_JS|emscripten_run_script)\w*')


def _inline(root, file):
    source = (root / file).read_text(encoding='utf-8')
    matches = list(INLINE.finditer(source))
    _require(matches and [m.start() for m in matches] == [m.start() for m in EMBED.finditer(source)],
             f'unsupported Emscripten inline script: {file}')
    for match in matches:
        prefix = source[:match.start('text')]
        column = len(prefix.rpartition('\n')[2].encode('utf-16-le')) // 2
        yield match[0], {'key': f'{file}#{match.start()}', 'text': match['text'],
                         'line': prefix.count('\n') + 1, 'column': column}


def _collect_inline(root, out, paths):
    sources, parts = [], []
    for file in paths:
        target = out / Path(file).name
        sources.append(target)
        with target.open('w') as unit:
            print('#include <emscripten.h>', file=unit)
            if target.suffix == '.cpp':
                print('extern "C" {', file=unit)
            for i, (macro, part) in enumerate(_inline(root, file)):
                parts.append(part)
                print(f'EMSCRIPTEN_KEEPALIVE void {target.stem}_{i}(void) {{ {macro} }}', file=unit)
            if target.suffix == '.cpp':
                print('}', file=unit)
    for name, text in [('control', 'function never() { myApp.unused(); } if (globalThis.location) location.reload.call(location);'),
                       ('untouched', 'myApp.untouched();')]:
        target = out / f'{name}.c'
        target.write_text('#include <emscripten.h>\n'
                          f'EMSCRIPTEN_KEEPALIVE void {name}(void) {{ EM_ASM({text}); }}\n')
        sources.append(target)
        parts.append({'key': name, 'text': text})
    subprocess.run(['emcc', *sources, '-O0', '--no-entry', '-sENVIRONMENT=node', '-sMODULARIZE=1',
                    '-sSINGLE_FILE=1', '-sWASM_ASYNC_COMPILATION=0', '-o', out / 'callbacks.js'], check=True)
    subprocess.run(['node', 'm64-webui/test/emscripten/callbacks.cjs', out.resolve()],
                   cwd=root, input=json.dumps(parts), text=True, check=True)


def collect(root: Path, out: Path, paths: list[str], variant: str):
    if variant == 'emscripten-inline':
        return _collect_inline(root, out, paths)
    subprocess.run(['node', Path(__file__).with_suffix('.cjs').resolve(), out.resolve()],
                   cwd=root, input=json.dumps({'sources': paths, 'tests': _tests(root)}),
                   text=True, check=True)


def _read(path):
    with path.open(encoding='utf-8') as stream:
        return json.load(stream)


def _require(ok, message):
    if not ok:
        raise ValueError(message)


def _count(n):
    _require(type(n) is int and n >= 0, 'invalid Istanbul hit count')
    return n


def _merge(seed, worker):
    for key, report in worker.items():
        _require(key in seed and key == report['path'], f'unexpected worker source: {key}')
        base = seed[key]
        for metric, name in MAPS.items():
            _require(report[name] == base[name] and report[metric].keys() == base[metric].keys(),
                     f'worker {name} mismatch: {key}')
            for i, hits in report[metric].items():
                if metric == 'b':
                    counts = base[metric][i]
                    _require(len(hits) == len(counts), f'missing edge: {key}:{i}')
                    for j, n in enumerate(hits):
                        counts[j] += _count(n)
                else:
                    base[metric][i] += _count(hits)


def _point(location, discriminator, count):
    start, end = location['start'], location['end']
    return [start['line'], start['column'], end['line'], end['column'], discriminator, count]


def _points(parts):
    # As in Istanbul's getLineCoverage, take the maximum statement hit count
    # per source line (not a sum of statements or separate HTML snippets).
    lines = {}
    result = {'statements': [], 'functions': [], 'branches': [], 'na': {}}
    for part in parts:
        prefix = part['path'].partition('#')[2] or 'module'
        for i, loc in part['statementMap'].items():
            count = part['s'][i]
            result['statements'].append(_point(loc, f'{prefix}:s:{i}', count))
            line = loc['start']['line']
            lines[line] = max(lines.get(line, 0), count)
        for i, fn in part['fnMap'].items():
            result['functions'].append(_point(fn['loc'], f'{prefix}:f:{i}:{fn["name"]}', part['f'][i]))
        for i, branch in part['branchMap'].items():
            kind = branch['type']
            locs = branch['locations']
            expected = {'if': 2, 'cond-expr': 2, 'switch': len(locs)}[kind]
            _require(len(locs) == len(part['b'][i]) == expected > 0, f'missing {kind} outcome')
            for j, loc in enumerate(locs):
                # No explicit else: Istanbul reports an empty span for the
                # fall-through. Keep that edge at its originating decision.
                if kind == 'if' and j == 1 and loc == {'start': {}, 'end': {}}:
                    loc = branch['loc']
                result['branches'].append(_point(loc, f'{prefix}:{kind}:{i}:{j}', part['b'][i][j]))
    result['lines'] = [[n, 0, n, 0, 'line', hits] for n, hits in sorted(lines.items())]
    for metric, name in (('lines', 'statement start lines'), ('statements', 'statement sites'),
                         ('functions', 'function bodies'), ('branches', 'branch outcomes')):
        if not result[metric]:
            result['na'][metric] = f'Istanbul AST of {len(parts)} source unit(s) contains no {name}'
    return result


def _normalize_inline(root, out, paths):
    raw = _read(out / 'inline.json')
    seed = raw['seed']
    glue = (out / 'callbacks.js').read_text(encoding='utf-8')
    by_file = {file: [] for file in paths}
    expected = set()
    for file in paths:
        for _, part in _inline(root, file):
            key, line, col = part['key'], part['line'], part['column']
            expected.add(key)
            item = seed[key]
            loc = {'start': {'line': line, 'column': col},
                   'end': {'line': line, 'column': col + len(part['text'])}}
            _require(glue.count(part['text']) == 1 and item['path'] == key and
                     item['statementMap'] == {'0': loc} and item['s'] == {'0': 0} and
                     not any(item[k] for k in ('fnMap', 'branchMap', 'f', 'b')),
                     f'invalid EM_ASM statement map: {key}')
            by_file[file].append(item)
    _require(seed.keys() == expected, 'unexpected EM_ASM source')
    _merge(seed, raw['hits'])
    return {file: _points(parts) for file, parts in by_file.items()}


def normalize(root: Path, out: Path, paths: list[str], variant: str) -> dict:
    if variant == 'emscripten-inline':
        return _normalize_inline(root, out, paths)
    raw = _read(out / 'seed.json')
    seed = raw['seed']
    by_file = {file: [] for file in paths}
    _require(raw['digests'].keys() == by_file.keys(), 'wrong web source inventory')
    for file in paths:
        digest = hashlib.sha256((root / file).read_bytes()).hexdigest()
        _require(digest == raw['digests'][file], f'stale web source: {file}')
        if file.endswith('.ts'):
            mapping = _read(out / 'app.js.map')
            _require(mapping['sources'] == [Path(file).name] and mapping['mappings'] and
                     mapping['file'] == Path(file).with_suffix('.js').name, f'invalid TS map: {file}')
    for key, part in seed.items():
        file, _, offset = key.partition('#')
        _require(file in by_file and part['path'] == key and
                 (offset.isdecimal() if file.endswith('.html') else file == key),
                 f'unmapped Istanbul source: {key}')
        by_file[file].append(part)
        for metric, name in MAPS.items():
            _require(part[metric].keys() == part[name].keys(), f'invalid {name}: {key}')
            for hits in part[metric].values():
                _require(all(_count(n) == 0 for n in (hits if metric == 'b' else [hits])),
                         f'nonzero baseline: {key}')
    for test in _tests(root):
        worker = _read(out / (test.replace('/', '-') + '.json'))
        _merge(seed, worker)
    # Independently catch dropped/collapsed sites or duplicate contributions
    # during istanbul-lib-coverage's location-based worker merge.
    _require(seed == _read(out / 'istanbul.json'), 'Istanbul merge differs from raw worker reports')
    return {file: _points(parts) for file, parts in by_file.items() if parts}
