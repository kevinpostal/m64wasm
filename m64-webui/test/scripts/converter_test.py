"""Run under PyPy 2.7 with coverage.py 5.5, matching the converter's syntax."""
import ast

import collections
import json
import os
import sys
import types
from cStringIO import StringIO

import coverage


def functions(code, classes):
    for const in code.co_consts:
        if isinstance(const, types.CodeType):
            if (const.co_firstlineno, const.co_name) not in classes:
                yield const.co_firstlineno, const.co_name
            for item in functions(const, classes):
                yield item


def measure(paths, units):
    calls = collections.Counter()

    def trace(frame, event, arg):
        code = frame.f_code
        if event == 'call' and code.co_filename in paths:
            calls[code.co_filename, code.co_firstlineno, code.co_name] += 1

    cov = coverage.Coverage(branch=True, data_file=None, config_file=False)
    cov.start()
    sys.setprofile(trace)
    try:
        units()
    finally:
        sys.setprofile(None)
        cov.stop()
    for path in paths:
        analysis = cov._analyze(path)
        with open(path, 'rb') as source:
            text = source.read()
        program = compile(text, path, 'exec', 0, True)
        classes = {(node.lineno, node.name) for node in ast.walk(ast.parse(text)) if isinstance(node, ast.ClassDef)}
        yield dict(statements=sorted(analysis.statements), executed=sorted(analysis.executed),
                   branches=sorted(analysis.branch_stats()), possible=analysis.arc_possibilities(),
                   arcs=analysis.arcs_executed(), functions=[[line, name, calls[path, line, name]]
                       for line, name in functions(program, classes)])


def instrument(path):
    # coverage.py arcs cannot distinguish operands on one line. Only probe
    # primitive comparisons, preserving their values and lazy evaluation.
    with open(path, 'rb') as source:
        tree = ast.parse(source.read(), path)
    sites = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.BoolOp):
            continue
        for index, expr in enumerate(node.values):
            if not isinstance(expr, ast.Compare) or len(expr.ops) != 1:
                raise ValueError('unsupported boolean expression')
            key = len(sites)
            sites.append([expr.lineno, expr.col_offset, index, 0, 0])
            call = ast.Call(ast.Name('_observe', ast.Load()), [ast.Num(key), expr], [], None, None)
            node.values[index] = ast.copy_location(call, expr)

    def observe(key, value):
        assert type(value) is bool
        sites[key][3 + int(value)] += 1
        return value

    return compile(ast.fix_missing_locations(tree), path, 'exec'), observe, sites


def controls():
    files = ['control.py', 'unused.py']
    for name in files:
        with open(name, 'w') as control:
            control.write('def spare():\n    return 3\nif yes:\n    value = 1\nelse:\n    value = 2\n')
    active, idle = measure(files, lambda: execfile(files[0], {'yes': True}))
    assert active['functions'] == [[1, 'spare', 0]] and not idle['executed']
    assert (3, 4) in active['arcs'] and (3, 6) in active['possible'] and (3, 6) not in active['arcs']
    with open('lazy.py', 'w') as script:
        script.write('if x == 1 and y == 2:\n    raise AssertionError\n')
    code, observe, sites = instrument('lazy.py')
    exec code in {'x': 0, '_observe': observe}  # y must not be looked up
    assert [s[3:] for s in sites] == [[1, 0], [0, 0]]


def run(path, text):
    original = sys.stdin, sys.stdout
    try:
        sys.stdin, sys.stdout = StringIO(text), StringIO()
        if isinstance(path, tuple):
            program, observe, _ = path
            exec program in {'_observe': observe}
        else:
            execfile(path, {})
        return sys.stdout.getvalue()
    finally:
        sys.stdin, sys.stdout = original


def cases(target):
    marker = '[12345678-90ABCDEF-C:45]'
    assert run(target, '') == ''
    assert run(target, '[abc\n[abc]\n' + marker) == '//[abc\n//[abc]\n'
    partial = 'Cheat10="Partial",81000000 ABC?\nCheat10_O=$42 Blue\n'
    assert run(target, partial + marker) == ' cn Partial\n  81000000 ???? 0042:"Blue"\n'
    # A new game flushes the previous game's codes, not its own header.
    assert run(target, '// heading\n//---\n//----\nx\nxyz\nunknown\n' + marker) == '// heading\n//unknown\n'
    game = marker + '\nName=Race\x00r\n'
    codes = ('Cheat0="Lives",80000000 0009\nCheat0_N=Start with nine\n'
             'Cheat1="Color",80000001 AB??\nCheat1_O=$01 Red,$02 Blue\n'
             'Cheat2="Word",81000000 ????\nCheat2_O=$1234 "Test"\n')
    expected = ('\ncrc 12345678-90ABCDEF-C:45\ngn Racer\n cn Lives\n  cd Start with nine\n'
                '  80000000 0009\n cn Color\n  80000001 ???? AB01:"Red",AB02:"Blue"\n'
                ' cn Word\n  81000000 ???? 1234:"\\"Test\\""\n')
    assert run(target, game + codes + marker + '\n' + marker) == expected + '\ncrc 12345678-90ABCDEF-C:45\n'
    assert run(target, 'Cheat0="Short",81000000 ????\nCheat0_O=$1\n' + marker) == ' cn Short\n  81000000 ????\n'


if __name__ == '__main__':
    target = os.path.abspath(sys.argv[1])
    controls()
    report, = measure([target], lambda: cases(target))
    probed = instrument(target)
    cases(probed)
    report['operands'] = probed[2]
    with open(sys.argv[2], 'w') as output:
        json.dump(report, output)
