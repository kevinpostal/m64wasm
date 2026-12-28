"""Map Bash POSIX-mode xtrace to the bundle scripts' shfmt syntax trees."""

import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from inventory import digest, load


TOOLS = 'm64-webui/code/src/mupen64plus-core/tools/'
BUNDLES = {TOOLS + name + '_binary_bundle.sh' for name in ('install', 'uninstall')}
CONTROL = '''unused() {
    false
}
if [ "$1" = yes ]; then
    echo selected
else
    echo missed
fi
'''
PARAMETERS = ('1', '2', '3', '4', '5', '6', 'INSTALL_STRIP_FLAG')
TRACE = re.compile(r'(\+{1,2})@(\d+):(\w*):(\d+(?:,\d+){6}):(.+)')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def collect(root: Path, out: Path, paths: list[str], variant: str):
    require(variant == 'shell' and set(paths) == BUNDLES, 'unexpected shell inventory')
    with tempfile.TemporaryDirectory(prefix='m64-shfmt-') as tmp:
        files = {p: root / p for p in paths}
        for name in ('control.sh', 'untouched.sh'):
            files[name] = Path(tmp) / name
            files[name].write_text(CONTROL)
        reports = {}
        for name, file in files.items():
            ast = subprocess.check_output(['shfmt', '-p', '--to-json'], input=file.read_bytes())
            reports[name] = {'sha256': digest(file), 'ast': json.loads(ast)}
        runs = json.loads(subprocess.check_output([sys.executable, root / 'm64-webui/test/scripts/bundle_test.py',
                                                  *files.values()]))
        for name, file in files.items():
            reports[name]['runs'] = runs.pop(file.name)
        require(not runs, 'unexpected bundle script')
        with (out / 'bundle.json').open('x') as stream:
            json.dump(reports, stream, separators=(',', ':'))


class Unsupported(Exception):
    """A syntactically valid shell construct without a trustworthy xtrace map."""


def supported(condition, detail):
    if not condition:
        raise Unsupported(detail)


def nodes(value):
    if isinstance(value, dict):
        if 'Type' in value:
            yield value
        for item in value.values():
            yield from nodes(item)
    elif isinstance(value, list):
        for item in value:
            yield from nodes(item)


def point(line, label):
    return [line, 0, line, 0, label, 0]


def measure(source, report):
    """Build a zero map first. Follow each execution's successive command locations."""
    tree = report['ast']
    require(tree['Type'] == 'File' and tree['Stmts'], 'missing shell syntax tree')
    require(isinstance(report['runs'], list), 'missing bundle traces')
    lines, functions, branches = {}, {}, []
    commands, successors, choices, defaults = {}, {}, {}, {}
    bodies, names = {}, {}
    text = source.splitlines()

    def outcomes(line, label, options=('then', 'else')):
        points = [point(line, f'{label}:{name}') for name in options]
        branches.extend(points)
        return points

    def command(call, follow, scope):
        supported(call['Type'] == 'CallExpr', 'non-simple shell command')
        line, end = call['Pos']['Line'], call['End']['Line']
        require(1 <= line <= end <= len(text), 'bad shell command span')
        supported(end not in commands and line not in lines, 'multiple commands on one line')
        commands[end] = (line, scope)
        lines[line] = point(line, 'line')
        successors[end] = follow
        args = call.get('Args', [])
        if args:
            names[end] = args[0]['Parts'][0].get('Value')
        for node in nodes(call):
            kind = node['Type']
            supported(kind in {'Lit', 'SglQuoted', 'DblQuoted', 'CallExpr', 'CmdSubst', 'ParamExp'},
                      f'unmapped shell expression {kind} at {line}')
            if kind == 'CmdSubst':
                nested = node['Stmts']
                supported(len(nested) == 1 and nested[0]['Cmd']['Type'] == 'CallExpr' and
                          nested[0]['Cmd']['Pos']['Line'] == line, f'complex substitution at {line}')
            if kind == 'ParamExp' and 'Exp' in node:
                param = node['Param']['Value']
                # shfmt 3.8 operators: :- and :=. A single unconditional assignment
                # lets us distinguish both arms from the parameter's input length.
                supported(param in PARAMETERS and
                          node['Exp']['Op'] in (71, 75) and end not in defaults and
                          len(call.get('Assigns', [])) == 1 and not args and not scope,
                          f'unmapped parameter expansion at {line}')
                defaults[end] = (PARAMETERS.index(param), outcomes(line, param, ('default', 'supplied')))
        return end

    def conditional(clause, follow, scope):
        other = conditional(clause['Else'], follow, scope) if 'Else' in clause else follow
        yes = block(clause['Then'], follow, scope)
        if 'Cond' not in clause:  # final else
            return yes
        cond = clause['Cond']
        supported(len(cond) == 1 and not cond[0].get('Negated'), 'complex shell condition')
        end = command(cond[0]['Cmd'], None, scope)
        supported(yes != other, 'indistinguishable shell branch successors')
        choices[end] = dict(zip((yes, other), outcomes(commands[end][0], 'if')))
        return end

    def block(statements, follow, scope):
        for statement in reversed(statements):
            supported(not statement.get('Background') and not statement.get('Negated'),
                      'background or negated command')
            cmd = statement['Cmd']
            if cmd['Type'] == 'IfClause':
                follow = conditional(cmd, follow, scope)
            elif cmd['Type'] == 'FuncDecl':
                name = cmd['Name']['Value']
                body = cmd['Body']['Cmd']
                supported(not scope and name not in functions and body['Type'] == 'Block',
                          f'unmapped function declaration {name}')
                functions[name] = point(cmd['Pos']['Line'], name)
                bodies[name] = block(body['Stmts'], None, name)
            else:
                follow = command(cmd, follow, scope)
        return follow

    first = block(tree['Stmts'], None, '')
    mapped = {i for end, (start, _) in commands.items() for i in range(start, end + 1)}
    mapped.update(p[0] for p in functions.values())
    for i, raw in enumerate(text, 1):
        if i not in mapped and not raw.lstrip().startswith('#'):
            require(raw.strip() in ('', '{', '}', 'fi', 'else'), f'missing shell syntax at {i}')
    require(sum(raw.count(':-') + raw.count(':=') for raw in text if not raw.lstrip().startswith('#'))
            == len(defaults), 'missing default expansion')

    for run in report['runs']:
        trace, status = run['trace'], run['status']
        require(type(status) is int and status in (0, 1) and trace.startswith('+@') and trace.endswith('\n'),
                'bad bundle trace')
        events = []
        records = iter(trace.splitlines())
        nested = False
        for record in records:
            match = TRACE.fullmatch(record)
            require(match, 'malformed xtrace event')
            depth, number, scope, lengths, spelling = match.groups()
            end = int(number)
            require(end in commands and commands[end][1] == scope, f'unmapped xtrace event {end}')
            # Bash logs both export and its assignment, and logs a substitution
            # before its parent (or alone for `which ginstall` with empty stdout).
            if events and events[-1][0] == end:
                require(nested or names.get(end) == 'export', f'duplicate event at {end}')
            else:
                events.append((end, list(map(int, lengths.split(',')))))
            nested = depth == '++'
            if not nested:
                name = names.get(end)
                if name and name != 'export':
                    require(spelling.partition(' ')[0].strip("'") == name,
                            f'command mismatch at {end}')
                # Bash uses the closing line of the multiline usage printf.
                for _ in range(end - commands[end][0]):
                    continuation = next(records, None)
                    require(continuation is not None and not TRACE.fullmatch(continuation),
                            f'truncated multiline trace at {end}')
        expected, resume = first, None
        for i, (end, lengths) in enumerate(events):
            require(expected == end, f'unexpected xtrace successor {expected} -> {end}')
            line, scope = commands[end]
            lines[line][-1] += 1
            after = events[i + 1][0] if i + 1 < len(events) else None
            expected = successors[end]
            if end in choices:
                require(after in choices[end], f'missing shell branch outcome at {line}')
                choices[end][after][-1] += 1
                expected = after
            if end in defaults:
                index, arms = defaults[end]
                # := is expanded *before* Bash writes PS4. The preceding
                # command's PS4 still sees the pre-assignment value.
                if index == 6:
                    previous, lengths = events[i - 1]
                    supported(i > 0 and PARAMETERS[index] not in text[commands[previous][0] - 1],
                              'strip flag has no unambiguous pre-assignment sample')
                arms[bool(lengths[index])][-1] += 1
            name = names.get(end)
            if name in bodies:
                supported(not scope, 'nested shell function call')
                require(after == bodies[name], f'missing function entry {name}')
                functions[name][-1] += 1
                resume, expected = expected, after
            elif name == 'exit':
                require(after is None and text[line - 1].strip() == f'exit {status}', 'bad exit evidence')
                expected = None
            elif scope and expected is None:
                expected, resume = resume, None
        # set -e also permits early termination on external command failure.
        require(expected is None or status != 0, 'truncated successful shell trace')
    return {'lines': sorted(lines.values()), 'functions': sorted(functions.values()),
            'branches': sorted(branches), 'na': {}}


def normalize(root: Path, out: Path, paths: list[str], variant: str):
    require(variant == 'shell' and set(paths) == BUNDLES, 'unexpected shell inventory')
    try:
        raw = load(out / 'bundle.json')
        require(raw.keys() == BUNDLES | {'control.sh', 'untouched.sh'}, 'missing shell report')
        require(raw['control.sh']['sha256'] == raw['untouched.sh']['sha256']
                == hashlib.sha256(CONTROL.encode()).hexdigest(), 'stale shell controls')
        active = measure(CONTROL, raw['control.sh'])
        idle = measure(CONTROL, raw['untouched.sh'])
        require(raw['control.sh']['ast'] == raw['untouched.sh']['ast']
                and {p[4]: p[-1] for p in active['branches']} == {'if:then': 1, 'if:else': 0}
                and active['functions'] == [point(1, 'unused')]
                and [p[0] for p in active['lines'] if p[-1]] == [4, 5]
                and all(idle[key] and not any(p[-1] for p in idle[key]) for key in ('lines', 'functions', 'branches')),
                'shell controls failed')
        result = {}
        for path in paths:
            require(raw[path]['sha256'] == digest(root / path), f'stale shell source {path}')
            try:
                result[path] = measure((root / path).read_text(), raw[path])
            except Unsupported as error:
                result[path] = {'unmeasured': str(error)}
        return result
    except (KeyError, IndexError, AttributeError, TypeError, Unsupported, OSError) as error:
        raise ValueError(f'invalid bundle evidence: {error}') from error
