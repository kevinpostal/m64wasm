import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from evidence import ADAPTERS, collect, verify


class FixtureReader:
    @staticmethod
    def collect(root, out, paths):
        # Raw input from a fixture, never registered in a product lane.
        (out / 'raw.json').write_bytes((root / 'input.json').read_bytes())

    @staticmethod
    def normalize(root, out, paths):
        return json.loads((out / 'raw.json').read_bytes())


class Collection(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.out = self.root / 'results'
        self.revision = {'revision': 'a' * 40, 'inventory': 'b' * 64}
        self.entries = {'a.c': {'lanes': {'native': ['clang18']}}}
        (self.root / 'a.c').write_text('int f(void) { return 0; }\n')
        (self.root / 'input.json').write_text(json.dumps({'a.c': {
            'lines': [[1, 0, 1, 0, 'line', 1]], 'functions': [[1, 4, 1, 5, 'f', 1]],
            'branches': [], 'na': {'branches': 'Only a return; no conditional expressions'}
        }}))
        self.enterContext(patch.dict(ADAPTERS, native=('clang18',)))
        self.enterContext(patch.dict(sys.modules, native=FixtureReader))
        self.enterContext(patch('evidence.identity', return_value=self.revision))
        self.collect()

    def collect(self):
        collect(self.root, self.out, self.entries, 'native')

    def verify(self):
        return verify(self.root, self.out, self.entries, 'native', self.revision)

    def test_no_reuse(self):
        with self.assertRaises(FileExistsError):
            self.collect()
        self.assertEqual(self.verify()['clang18']['a.c']['metrics']['functions'][0][-1], 1)

    def test_rewritten_source(self):
        (self.root / 'a.c').write_text('int f(void) { return 1; }\n')
        with self.assertRaisesRegex(ValueError, 'stale'):
            self.verify()

    def test_revision(self):
        self.revision['revision'] = 'c' * 40
        with self.assertRaisesRegex(ValueError, 'revision'):
            self.verify()

    def test_wrong_source_set(self):
        self.entries['not_imported.c'] = self.entries['a.c']
        with self.assertRaisesRegex(ValueError, 'missing instrumented sources'):
            self.verify()

    def test_silently_removed_point(self):
        path = self.out / 'native/normalized.json'
        data = json.loads(path.read_bytes())
        data['sources']['a.c']['metrics']['lines'].clear()
        path.write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, 'mapping'):
            self.verify()
