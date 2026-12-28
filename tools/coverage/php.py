"""PHP save units. Xdebug exports per-process hit bits, not invocation counts."""

from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


INDEX = 'm64-webui/server/php/index.php'
CONTROL = 'm64-webui/test/php/control.php'
CASES = {
    'control': b'on',
    'missing': b'sqlite3 extension missing',
    'first': b'preparing database\ndatabase prepared\n{"message":"API Working"}',
    'existing': b'Wrong Password',
}


def collect(root: Path, out: Path, paths: list[str]):
    php = ['php', '-d', 'opcache.enable_cli=0', '-d', 'error_reporting=-1',
           '-d', 'display_errors=stderr', '-d', 'log_errors=0']
    if extension := os.environ.get('XDEBUG_EXTENSION'):
        php.extend(['-d', f'zend_extension={extension}'])
    env = {**os.environ, 'XDEBUG_MODE': 'coverage'}
    with tempfile.TemporaryDirectory(prefix='m64-php-') as scratch:
        # Preserve __DIR__ and the actual opener, but never deploy a database or
        # read an existing one. Only the first/existing CLI requests share it.
        for path in [*paths, CONTROL]:
            target = Path(scratch) / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / path, target)
        for case, expected in CASES.items():
            disabled = 'header,filter_input'
            if case == 'missing':
                disabled += ',extension_loaded'
            result = subprocess.run(
                [*php, '-d', f'disable_functions={disabled}', root / 'm64-webui/test/php/coverage.php',
                 case, out / f'{case}.json'], cwd=scratch, env=env, check=True, stdout=subprocess.PIPE,
            )
            if result.stdout != expected:
                raise ValueError(f'PHP {case}: unexpected response {result.stdout!r}')


def _bit(value):
    if type(value) is not int or value not in (0, 1):
        raise ValueError(f'Invalid Xdebug hit: {value!r}')
    return value


def _points(source, raw):
    if hashlib.sha256(source).hexdigest() != raw['sha256']:
        raise ValueError('Stale PHP source')
    text = source.split(b'\n')
    coverage = raw['coverage']
    sites = raw['sites']
    lines, functions, branches = {}, {}, {}
    for key, hit in coverage['lines'].items():
        line = int(key)
        if type(hit) is not int or hit not in (-2, -1, 1) or not 1 <= line <= len(text):
            raise ValueError(f'Invalid Xdebug line: {key}={hit}')
        # Zend inserts a return at EOF and a dead return after an explicit
        # function return. Neither is an executable source statement.
        if line == len(text) and not text[-1]:
            continue
        if hit == -2:
            if text[line - 1].strip() != b'}':
                raise ValueError(f'Unmapped dead PHP line {line}')
            continue
        lines[line, 'line'] = int(hit == 1)
    if not lines or set(coverage['functions']) != {'{main}', *sites['functions']}:
        raise ValueError('Missing PHP line map or function body')

    for name, function in coverage['functions'].items():
        blocks = function['branches']
        # PHP encodes a dense integer-keyed array as a JSON list.
        items = enumerate(blocks) if isinstance(blocks, list) else blocks.items()
        by_op = {int(key): block for key, block in items}
        if name != '{main}':
            functions[sites['functions'][name], name] = _bit(by_op[0]['hit'])
        for start, block in by_op.items():
            targets, hits = block['out'], block['out_hit']
            if (start != block['op_start'] or block['op_end'] < start
                    or len(targets) != len(hits) or len(targets) > 2):
                raise ValueError(f'Invalid PHP block: {name}:{start}')
            if len(targets) < 2:  # unconditional jump or return, not a decision
                continue
            line = block['line_end']
            if (len(set(targets)) != 2 or not by_op.keys() >= set(targets)
                    or (line, 'line') not in lines or max(hits) != _bit(block['hit'])):
                raise ValueError(f'Unmapped PHP branch: {name}:{start}')
            for target, hit in zip(targets, hits, strict=True):
                branches[line, f'{name}:{start}->{target}'] = _bit(hit)
    if Counter(line for line, _ in branches) != Counter(sites['conditions'] * 2):
        raise ValueError('Xdebug did not map both outcomes of every PHP condition')
    return {'lines': lines, 'functions': functions, 'branches': branches}


def _report(root, out, case, paths):
    raw = json.loads((out / f'{case}.json').read_bytes())
    if (raw['case'] != case or not raw['php'].startswith('8.3.') or raw['xdebug'] != '3.5.3'
            or raw['files'].keys() != set(paths)):
        raise ValueError(f'PHP {case}: unexpected toolchain or missing source: {set(paths) ^ raw["files"].keys()}')
    return {path: _points((root / path).read_bytes(), raw['files'][path]) for path in paths}


def normalize(root: Path, out: Path, paths: list[str]) -> dict:
    control = _report(root, out, 'control', [CONTROL])[CONTROL]
    if (control['functions'] != {(3, 'choose'): 1, (10, 'uncalled'): 0}
            or sorted(control['branches'].values()) != [0, 1]
            or control['lines'][5, 'line'] != 1 or control['lines'][7, 'line'] != 0
            or control['lines'][11, 'line'] != 0):
        raise ValueError('Unreliable PHP control coverage')

    combined = _report(root, out, 'first', paths)
    for case, expected in [('existing', paths), ('missing', [INDEX])]:
        for path, record in _report(root, out, case, expected).items():
            for metric, points in record.items():
                previous = combined[path][metric]
                if previous.keys() != points.keys():
                    raise ValueError(f'Inconsistent PHP {metric} in {path}')
                for key, hit in points.items():
                    previous[key] |= hit

    results = {}
    for path, record in combined.items():
        result = {'na': {}}
        for metric, points in record.items():
            result[metric] = [[line, 0, line, 0, tag, hits] for (line, tag), hits in sorted(points.items())]
            if not points:
                result['na'][metric] = f'No {metric} in PHP token stream or Xdebug opcode map'
        results[path] = result
    return results
