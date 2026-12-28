from pathlib import Path
import tempfile
import unittest

from evidence import validate


class Points(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name) / 'unit.js'
        self.source.write_text('if (a) f();\n')
        self.data = {'lines': [[1, 0, 1, 0, 'line', 1]],
                     'functions': [], 'na': {'functions': 'No function declarations or expressions'},
                     'statements': [[1, 0, 1, 11, 'if', 1], [1, 7, 1, 11, 'call', 0]],
                     'branches': [[1, 0, 1, 11, 'then', 0], [1, 0, 1, 11, 'else', 1]]}

    def validate(self):
        validate(self.source.name, self.data, self.source, 'web')

    def test_bad_coordinates(self):
        for span in ([0, 0, 1, 0], [1, 2, 1, 1], [1, 0, 1, 12], [1, 0, 3, 0]):
            with self.subTest(span=span), self.assertRaisesRegex(ValueError, 'invalid span'):
                self.data['lines'][0][:4] = span
                self.validate()

    def test_non_counts(self):
        for hits in (True, -1, 0.5, '1', None):
            with self.subTest(hits=hits), self.assertRaisesRegex(ValueError, 'count'):
                self.data['lines'][0][-1] = hits
                self.validate()

    def test_discriminator_cannot_repeat(self):
        self.data['branches'][0][-2] = 'else'
        with self.assertRaisesRegex(ValueError, 'duplicate point'):
            self.validate()

    def test_missing_metrics_and_fake_na(self):
        self.data['na']['branches'] = 'No conditionals'
        with self.assertRaisesRegex(ValueError, 'conflicting'):
            self.validate()
        del self.data['branches']
        with self.assertRaisesRegex(ValueError, 'expected'):
            self.validate()
