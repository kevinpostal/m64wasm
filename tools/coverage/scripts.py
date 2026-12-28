"""Legacy command-line tools must run under their actual interpreter."""

import os
from pathlib import Path
import subprocess
import tempfile

from inventory import load


def collect(root, out, paths, variant):
    if variant == 'shell':
        import bundle
        return bundle.collect(root, out, paths, variant)
    converter, = paths
    with tempfile.TemporaryDirectory(prefix='m64-converter-') as scratch:
        subprocess.run([os.environ['PYPY2'], root / 'm64-webui/test/scripts/converter_test.py',
                        root / converter, out / 'converter.json'], cwd=scratch, check=True,
                       env={**os.environ, 'PYTHONPATH': os.environ['COVERAGE_PY_55']})


def normalize(root: Path, out: Path, paths, variant):
    if variant == 'shell':
        import bundle
        return bundle.normalize(root, out, paths, variant)
    converter, = paths
    raw = load(out / 'converter.json')
    executed = set(raw['executed'])
    arcs = set(map(tuple, raw['arcs']))
    decisions = set(raw['branches'])
    lines = [[i, 0, i, 0, 'line', int(i in executed)] for i in raw['statements']]
    functions = [[i, 0, i, 0, name, hits] for i, name, hits in raw['functions']]
    branches = [[i, 0, i, 0, f'to:{j}', int((i, j) in arcs)]
                for i, j in raw['possible'] if i in decisions]
    if not lines or not functions or not branches or {p[0] for p in branches} != decisions:
        raise ValueError('Missing converter sites')
    return {converter: {'lines': lines, 'branches': branches, 'functions': functions, 'na': {}}}
