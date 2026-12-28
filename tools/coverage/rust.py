"""Rust unit coverage. Keep incomplete LLVM maps diagnostic-only."""

from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import tempfile


NIGHTLY = '+nightly-2026-05-25'
CRATE = 'm64-netplayd'
MAIN = f'{CRATE}/src/main.rs'
UNTOUCHED = f'{CRATE}/src/untouched.rs'
CONTROL = {
    MAIN: '''mod untouched;
fn one(flag: bool) -> u8 {
    if flag { 1 } else { 2 }
}
fn spare() -> u8 { 3 }
fn fallible(input: Option<u8>) -> Option<u8> {
    let value = input?;
    match value { 1 => Some(1), _ => None }
}
fn main() {}
#[cfg(test)] mod tests;
''',
    UNTOUCHED: 'pub fn untouched() -> u8 { 4 }\n',
}
CONTROL_TESTS = '''mod unit {
    #[test]
    fn positive() {
        assert_eq!(crate::one(true), 1);
        assert_eq!(crate::fallible(Some(1)), Some(1));
    }
}
mod integration {
    #[test]
    fn not_a_unit() {
        assert_eq!(crate::one(false), 2);
        assert_eq!(crate::spare(), 3);
        assert_eq!(crate::untouched::untouched(), 4);
    }
}
'''


def _run(crate, output, env=None):
    subprocess.run([
        'cargo', NIGHTLY, 'llvm-cov', '--locked', '--branch', '--json',
        '--output-path', output.resolve(), '--bin', 'netplayd', '--', 'tests::unit::',
    ], check=True, cwd=crate, env=env)


def _require(condition, message):
    if not condition:
        raise ValueError(f'Rust coverage: {message}')


def _number(value):
    _require(type(value) is int and value >= 0, 'invalid LLVM count or offset')
    return value


def _span(region, source):
    line, col, end, stop = map(_number, region[:4])
    _require(1 <= line <= end <= len(source) and (line, col) < (end, stop)
             and 1 <= col <= len(source[line - 1]) + 1
             and 1 <= stop <= len(source[end - 1]) + 1, 'invalid LLVM source span')
    return [line, col - 1, end, stop - 1]


def _points(report, sources):
    raw = json.loads(report)
    _require(raw['type'] == 'llvm.coverage.json.export' and raw['version'] == '3.1.0'
             and raw['cargo_llvm_cov']['version'] == '0.9.4', 'unexpected LLVM export version')
    # The checker may be on another machine. Resolve against the recorded manifest,
    # not the checker's checkout or an ambiguous filename suffix.
    manifest = Path(raw['cargo_llvm_cov']['manifest_path'])
    _require(manifest.is_absolute() and manifest.parts[-2:] == (CRATE, 'Cargo.toml'),
             'wrong crate')
    data, = raw['data']
    files = {item['filename']: item for item in data['files']}
    _require(len(files) == len(data['files']), 'duplicate LLVM file')
    result = {}
    for path, text in sources.items():
        source = text.encode().splitlines()
        filename = str(manifest.parent.parent / path)
        file = files[filename]
        _require(not file['expansions'] and not file['mcdc_records'] and file['segments'],
                 'unsupported or absent LLVM mapping')
        functions, lines, branches = [], [], []
        names = set()
        mapped = Counter()
        sites = {'functions': set(), 'regions': set(), 'lines': set(), 'branches': set()}
        for fn in data['functions']:
            if filename not in fn['filenames']:
                continue
            name = fn['name']
            _require(fn['filenames'] == [filename] and name and name not in names,
                     'ambiguous function mapping')
            names.add(name)
            first = fn['regions'][0]
            _require(fn['count'] == first[4], 'function count disagrees with entry')
            entry = tuple(_span(first, source))
            functions.append([*entry, name, _number(fn['count'])])
            sites['functions'].add(entry)
            # Retain individual monomorphizations, including unexecuted ones. Rust
            # emits code regions here, not independent statement measurements.
            hits = {}
            for region in fn['regions']:
                _require(region[5:] == [0, 0, 0], 'unsupported code region')
                span = _span(region, source)
                sites['regions'].add((entry, *span))
                start, _, end, _ = span
                count = _number(region[4])
                for line in range(start, end + 1):
                    hits[line] = max(hits.get(line, 0), count)
            lines.extend([line, 0, line, 0, name, count] for line, count in hits.items())
            sites['lines'].update((entry, line) for line in hits)
            for branch in fn['branches']:
                _require(branch[6:] == [0, 0, 4], 'unsupported branch region')
                mapped[tuple(branch)] += 1
                span = _span(branch, source)
                for outcome, count in zip(('true', 'false'), branch[4:6], strict=True):
                    branches.append([*span, f'{name}:{outcome}', _number(count)])
                    sites['branches'].add((entry, *span, outcome))
        # LLVM can additionally list folded conditions at file level. They do
        # not have independent counters and cannot be credited as taken.
        folded = Counter(map(tuple, file['branches']))
        _require(not (mapped - folded), 'inconsistent branch maps')
        for branch in folded - mapped:
            _span(branch, source)
            _require(branch[4:] == (0, 0, 0, 0, 4), 'unattributed branch counts')
        # File summaries count a generic function only once. Check the site
        # universe at that granularity without merging the actual hit records.
        for metric, locations in sites.items():
            summary = file['summary'][metric]
            _require(len(locations) == _number(summary['count'])
                     and _number(summary['covered']) <= len(locations),
                     f'inconsistent {metric} totals')
        summary = file['summary']['instantiations']
        _require(functions and len(functions) == summary['count']
                 and sum(f[-1] > 0 for f in functions) == summary['covered'],
                 'inconsistent function totals')
        result[path] = {'lines': sorted(lines), 'functions': sorted(functions),
                        'branches': sorted(branches)}
    return result


def _control(out):
    control = _points((out / 'control.json').read_bytes(), CONTROL)
    main = control[MAIN]
    _require([(p[0], p[4].rsplit(':', 1)[1], p[5]) for p in main['branches']]
             == [(3, 'false', 0), (3, 'true', 1)],
             'unexpected if, match or ? mapping; review compiler support')
    _require([(p[0], p[5]) for p in main['functions']] == [(2, 1), (5, 0), (6, 1), (10, 0)]
             and [(p[0], p[5]) for p in main['lines'] if p[0] in (3, 5, 7, 8)]
             == [(3, 1), (5, 0), (7, 1), (8, 1)], 'unused function or unit filter lost')
    untouched = control[UNTOUCHED]
    _require(not untouched['branches'] and all([p[-1] for p in untouched[key]] == [0]
             for key in ('functions', 'lines')), 'untouched source not measured at zero')


def _diagnostic(root, out, paths):
    _require(paths == [MAIN], 'unexpected production inventory')
    source = (root / MAIN).read_bytes()
    report = (out / 'llvm.json').read_bytes()
    points = _points(report, {MAIN: source.decode()})
    _require(points[MAIN]['branches'] and any(p[-1] for p in points[MAIN]['functions']),
             'missing branches or no production functions exercised')
    return json.dumps({
        'source_sha256': sha256(source).hexdigest(),
        'llvm_sha256': sha256(report).hexdigest(),
        'control_sha256': sha256((out / 'control.json').read_bytes()).hexdigest(),
        **points,
    }, separators=(',', ':')).encode()


def collect(root: Path, out: Path, paths: list[str]):
    with tempfile.TemporaryDirectory() as tmp:
        fixture = Path(tmp)
        crate = fixture / CRATE
        (crate / 'src').mkdir(parents=True)
        (crate / 'Cargo.toml').write_text(
            '[package]\nname="netplayd"\nversion="0.0.1"\nedition="2024"\n')
        for path, text in CONTROL.items():
            (fixture / path).write_text(text)
        (crate / 'src/tests.rs').write_text(CONTROL_TESTS)
        env = dict(os.environ, CARGO_TARGET_DIR=str(fixture / 'target'))
        subprocess.run(['cargo', NIGHTLY, 'generate-lockfile', '--offline'], cwd=crate,
                       env=env, check=True)
        _run(crate, out / 'control.json', env)
        _control(out)
        env = os.environ.copy()
        env.setdefault('CARGO_TARGET_DIR', str(fixture / 'daemon-target'))
        _run(root / CRATE, out / 'llvm.json', env)
    (out / 'partial.json').write_bytes(_diagnostic(root, out, paths))


def normalize(root: Path, out: Path, paths: list[str]):
    _control(out)
    _require(_diagnostic(root, out, paths) == (out / 'partial.json').read_bytes(),
             'partial diagnostic disagrees with raw report')
    return {MAIN: {'unmeasured': 'Rust nightly 2026-05-25 --branch omits match arms and ? '
                   'error edges (control lines 7-8); partial.json is diagnostic only.'}}
