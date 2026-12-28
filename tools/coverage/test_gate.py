import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from evidence import ADAPTERS, collect
from gate import check
from test_collection import FixtureReader


class Gate(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.out = self.root / 'report'
        self.out.mkdir()
        self.entries = {'main.js': {'lanes': {'web': ['istanbul']}}}
        self.source = self.root / 'main.js'
        self.source.write_text('function f(x) {\n  if (x) return 1;\n  return 2;\n}\n')
        self.points = {'lines': [[n, 0, n, 0, 'line', 1] for n in (2, 3)],
                       'functions': [[1, 9, 1, 10, 'f', 2]],
                       'statements': [[2, 2, 2, 18, 'if', 2], [2, 9, 2, 18, 'return1', 1],
                                      [3, 2, 3, 11, 'return2', 1]],
                       'branches': [[2, 6, 2, 7, edge, 1] for edge in ('true', 'false')], 'na': {}}
        self.raw = {'main.js': self.points}
        self.enterContext(patch.dict(ADAPTERS, {'web': ('istanbul',)}, clear=True))
        self.enterContext(patch.dict(sys.modules, web=FixtureReader))
        revision = {'revision': 'a' * 40, 'inventory': 'b' * 64}
        for module in ('gate', 'evidence'):
            self.enterContext(patch(module + '.identity', return_value=revision))

    def prepare(self):
        (self.root / 'input.json').write_text(json.dumps(self.raw))
        collect(self.root, self.out, self.entries, 'web')

    def evaluate(self, expected):
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            code = check(self.root, self.out, self.entries, [])
        result = json.loads((self.out / 'summary.json').read_bytes())
        self.assertEqual(code, expected, result['errors'])
        self.assertIn(result['status'], (self.out / 'summary.md').read_text())
        return result

    def test_complete(self):
        self.prepare()
        result = self.evaluate(0)
        self.assertEqual(result['measured'][0]['counts']['branches'], {'covered': 2, 'total': 2})

    def test_untouched_file(self):
        self.entries['unused.js'] = self.entries['main.js']
        (self.root / 'unused.js').write_bytes(self.source.read_bytes())
        untouched = json.loads(json.dumps(self.points))
        for metric in ('lines', 'statements', 'branches', 'functions'):
            for point in untouched[metric]:
                point[-1] = 0
        self.raw['unused.js'] = untouched
        self.prepare()
        unused = self.evaluate(1)['measured'][1]
        self.assertEqual(unused['path'], 'unused.js')
        self.assertEqual(unused['counts']['functions'], {'covered': 0, 'total': 1})

    def test_no_rounding(self):
        self.source.write_text('f();\n' * 10000)
        self.points['lines'] = [[n, 0, n, 0, 'line', int(n != 10000)] for n in range(1, 10001)]
        self.points['statements'] = [[1, 0, 1, 4, 'call', 1]]
        for metric in ('branches', 'functions'):
            self.points[metric] = []
            self.points['na'][metric] = 'Only call statements'
        self.prepare()
        item = self.evaluate(1)['measured'][0]
        self.assertEqual(item['counts']['lines'], {'covered': 9999, 'total': 10000})
        self.assertEqual(item['uncovered'], [[10000, 0, 10000, 0, 'line', 'lines']])

    def miss(self, metric):
        point = self.points[metric][-1]
        point[-1] = 0
        self.prepare()
        self.assertEqual(self.evaluate(1)['measured'][0]['uncovered'], [[*point[:-1], metric]])

    def test_false_edge(self):
        self.miss('branches')

    def test_statement(self):
        self.miss('statements')

    def test_function(self):
        self.miss('functions')

    def test_one_hit_cannot_offset_another(self):
        self.points['branches'][0][-1] = 10000
        self.miss('branches')

    def test_duplicate_point(self):
        self.prepare()
        self.points['branches'][1] = self.points['branches'][0]
        (self.out / 'web/raw.json').write_text(json.dumps(self.raw))
        self.assertIn('duplicate point', self.evaluate(2)['errors'][0])

    def test_no_sites_with_static_evidence(self):
        self.source.write_text('// no executable statements\n')
        self.raw['main.js'] = {metric: [] for metric in self.points if metric != 'na'}
        self.raw['main.js']['na'] = {metric: 'Comment only' for metric in self.raw['main.js']}
        self.prepare()
        self.assertEqual(self.evaluate(0)['measured'][0]['counts']['lines'], {'covered': 0, 'total': 0})

    def test_incomplete_raw_branch_mapping(self):
        self.raw['main.js'] = {'unmeasured': 'compiler omitted switch arms'}
        self.prepare()
        self.assertEqual(self.evaluate(1)['unmeasured'][0]['reason'], 'compiler omitted switch arms')

    def test_unmapped_variant(self):
        self.entries['main.js']['lanes']['web'].append('different-build')
        self.prepare()
        self.assertEqual(self.evaluate(1)['unmeasured'][0]['variant'], 'different-build')

    def test_malformed_inventory_preserves_diagnostics(self):
        self.prepare()
        self.entries.update({'stale': None, 'bad': {'lanes': {'web': None}}})
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            code = check(self.root, self.out, self.entries, ['bad: invalid web variants'])
        self.assertEqual(code, 2)
        result = json.loads((self.out / 'summary.json').read_bytes())
        self.assertEqual(result['errors'], ['bad: invalid web variants'])
        self.assertEqual([row['path'] for row in result['measured']], ['main.js'])

    def test_malformed(self):
        self.prepare()
        (self.out / 'web/normalized.json').write_text('{')
        self.evaluate(2)

    def test_stale(self):
        self.prepare()
        self.source.write_text(self.source.read_text() + 'f(false);')
        self.assertIn('stale', self.evaluate(2)['errors'][0])

    def test_missing_lane(self):
        self.assertEqual(self.evaluate(2)['unmeasured'][0]['lane'], 'web')
