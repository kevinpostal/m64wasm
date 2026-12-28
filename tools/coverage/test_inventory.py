import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from inventory import digest, inventory, MANIFEST


class InventoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.manifest = self.root / MANIFEST
        self.manifest.parent.mkdir(parents=True)
        self.source = self.root / 'never loaded.js'
        self.source.write_text('throw Error();')
        self.entries = {
            MANIFEST: {'class': 'test', 'lanes': {}, 'evidence': 'inventory'},
            self.source.name: {'class': 'production', 'lanes': {'web': ['istanbul']},
                               'evidence': 'standalone command'},
        }
        self.manifest.write_text(json.dumps(self.entries))
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)
        # A temporary index; no commits, user config or identity needed.
        subprocess.run(['git', 'update-index', '--add', MANIFEST, self.source.name],
                       cwd=self.root, check=True)

    def test_proposed_includes_untracked(self):
        (self.root / 'new.js').write_text('work()')
        self.assertEqual(inventory(self.root)[1], [])
        self.assertIn('new.js: unclassified (unmeasured)', inventory(self.root, True)[1])

    def test_stale_path_and_missing_owner(self):
        self.entries['removed.c'] = self.entries[MANIFEST]
        self.entries[self.source.name]['lanes'] = {}
        self.manifest.write_text(json.dumps(self.entries))
        errors = inventory(self.root)[1]
        self.assertIn('removed.c: stale classification', errors)
        self.assertTrue(any(self.source.name in message for message in errors))

    def test_duplicate_key(self):
        self.manifest.write_text('{"x":{}, "x":{}}')
        with self.assertRaisesRegex(ValueError, 'duplicate key: x'):
            inventory(self.root)

    def test_hand_edits_to_generated_file(self):
        output = self.root / 'bundle.js'
        output.write_text('work()')
        self.entries[output.name] = {'class': 'generated', 'lanes': {}, 'evidence': 'compiler',
                                     'sha256': digest(output)}
        self.manifest.write_text(json.dumps(self.entries))
        self.assertEqual(inventory(self.root, True)[1], [])
        output.write_text('work(); handEdit()')
        self.assertIn('bundle.js: reclassify changed non-production file', inventory(self.root, True)[1])
