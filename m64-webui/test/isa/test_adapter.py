"""Run with PYTHONPATH=tools/coverage python -m unittest discover -s m64-webui/test/isa."""

import json
from pathlib import Path
import tempfile
import unittest

import isa
from units import _audio


class AssemblyControls(unittest.TestCase):
    def test_debug_info_must_not_change_inline_instructions(self):
        audio = Path(__file__).resolve().parents[2] / 'code/src/libretro-common/audio/conversion'
        for variant in isa.ARM:
            with self.subTest(variant=variant), tempfile.TemporaryDirectory() as work:
                report = isa._assemble(audio, 'float_to_s16_neon.c', variant, Path(work))
                code, _, _, _, entries = isa._decode(report)
                report['runs'] = [_audio(entries[0], code, 8)]
                self.assertEqual([p[-1] for p in isa._points(report)['branches']], [0, 1])
                report['listing'] = report['listing'].replace(code[0:4][::-1].hex(), '00000000', 1)
                with self.assertRaisesRegex(ValueError, 'changed the instruction stream'):
                    isa._points(report)

    def test_short_buffer_does_not_cover_loop_or_unused_entries(self):
        audio = Path(__file__).resolve().parents[2] / 'code/src/libretro-common/audio/conversion'
        for variant in isa.ARM:
            with self.subTest(variant=variant), tempfile.TemporaryDirectory() as work:
                root = Path(work)
                paths = ['short.S', 'untouched.S']
                (root / paths[0]).write_bytes((audio / 'float_to_s16_neon.S').read_bytes() +
                                             b'\n.globl unused\nunused:\n    bx lr\n')
                (root / paths[1]).write_bytes((audio / 's16_to_float_neon.S').read_bytes())
                short, untouched = [isa._assemble(root, path, variant, root) for path in paths]
                code, _, _, _, entries = isa._decode(short)
                short['runs'] = [_audio(entries[0], code, 8)]
                untouched['runs'] = []
                (root / 'isa.json').write_text(json.dumps([short, untouched]))
                measured, idle = isa.normalize(root, root, paths, variant).values()
                self.assertEqual({p[4].split(':')[1]: p[-1] for p in measured['branches']},
                                 {'taken': 0, 'fallthrough': 1})
                self.assertEqual({p[4].split(':')[1]: p[-1] for p in measured['functions']},
                                 {'convert_float_s16_asm': 1, 'unused': 0})
                self.assertEqual([p[-1] for p in measured['lines'] if not p[-1]], [0])
                for metric in ('lines', 'functions', 'branches'):
                    self.assertEqual({p[-1] for p in idle[metric]}, {0})
