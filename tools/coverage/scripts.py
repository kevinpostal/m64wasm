"""Legacy command-line tools must run under their actual interpreter."""

from collections import Counter
import os
from pathlib import Path
import subprocess
import tempfile
import tokenize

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
    # This converter uses one flat boolean chain per line. Reconcile the
    # Python 2 probes against source tokens without needing PyPy in the gate.
    with (root / converter).open() as source:
        operators = Counter(t.start[0] for t in tokenize.generate_tokens(source.readline)
                            if t.type == tokenize.NAME and t.string in ('and', 'or'))
    expected = {(line, i) for line, count in operators.items() for i in range(count + 1)}
    sites = raw['operands']
    if len(sites) != len(expected) or {(p[0], p[2]) for p in sites} != expected:
        raise ValueError('Incomplete short-circuit mapping')
    for line, col, index, no, yes in sites:
        for outcome, hits in [('false', no), ('true', yes)]:
            branches.append([line, col, line, col, f'operand:{index}:{outcome}', hits])
    return {converter: {'lines': lines, 'branches': branches, 'functions': functions, 'na': {}}}
