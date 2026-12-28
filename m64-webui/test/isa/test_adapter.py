"""Run with PYTHONPATH=tools/coverage python -m unittest discover -s m64-webui/test/isa."""

import json
from pathlib import Path
import re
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
                thumb = variant in isa.THUMB_TARGETS
                report['runs'] = [_audio(entries[0], code, 8, thumb=thumb)]
                self.assertEqual([p[-1] for p in isa._points(report)['branches']], [0, 1])
                report['runs'].append(_audio(entries[0], code, 16, thumb=thumb))
                self.assertEqual([p[-1] for p in isa._points(report)['branches']], [1, 2])
                if variant == isa.THUMB_MACHO:
                    broken = report['symbols'].replace('[Thumb] ', '', 1)
                    with self.assertRaisesRegex(ValueError, 'Invalid Mach-O Thumb symbol'):
                        isa._points(dict(report, symbols=broken))
                original = report['listing']
                # Damage each half of the wide first instruction, then the
                # narrow return. A parser that skips either width must fail.
                words = (code[:2], code[2:4], code[-2:]) if thumb else (code[:4],)
                for word in words:
                    report['listing'] = re.sub(r'\b' + word[::-1].hex() + r'\b', '00' * len(word), original, count=1)
                    with self.assertRaisesRegex(ValueError, 'changed the instruction stream'):
                        isa._points(report)

    def test_thumb_entry_and_line_table_must_cover_the_whole_stream(self):
        audio = Path(__file__).resolve().parents[2] / 'code/src/libretro-common/audio/conversion'
        with tempfile.TemporaryDirectory() as work:
            report = isa._assemble(audio, 's16_to_float_neon.c', isa.THUMB, Path(work))
            code, _, lines, _, entries = isa._decode(report)
            report['runs'] = [_audio(entries[0], code, 16, thumb=True)]
            points = isa._points(report)
            self.assertEqual([p[-1] for p in points['branches']], [1, 1])
            self.assertEqual([p[-1] for p in points['functions']], [1])
            self.assertEqual({p[-1] for p in points['lines']}, {1, 2})
            self.assertEqual(report['runs'][0][-1], max(lines))
            symbols = report['symbols']
            with self.assertRaisesRegex(ValueError, 'Invalid Thumb symbol'):
                isa._points(dict(report, symbols=symbols.replace('00000001', '00000000', 1)))
            with self.assertRaisesRegex(ValueError, 'mixed Thumb mapping'):
                isa._points(dict(report, symbols=symbols.replace('$t.', '$a.')))
            with self.assertRaisesRegex(ValueError, 'Missing ARM entry alias'):
                isa._points(dict(report, symbols=re.sub(r'^.*_convert_s16_float_asm$', '', symbols, flags=re.M)))
            with self.assertRaisesRegex(ValueError, 'Incomplete inline line table'):
                isa._points(dict(report, listing=report['listing'].replace('end_sequence', '')))
            listing = re.sub(r'^0x.* is_stmt *$', '', report['listing'], count=1, flags=re.M)
            with self.assertRaisesRegex(ValueError, 'Mismatched source address'):
                isa._points(dict(report, listing=listing))

    def test_short_buffer_does_not_cover_loop_or_unused_entries(self):
        audio = Path(__file__).resolve().parents[2] / 'code/src/libretro-common/audio/conversion'
        for variant in isa.ARM.keys() - {isa.THUMB}:  # The .S sources explicitly select .arm on ELF.
            with self.subTest(variant=variant), tempfile.TemporaryDirectory() as work:
                root = Path(work)
                paths = ['short.S', 'untouched.S']
                thumb = variant == isa.THUMB_MACHO
                tag = b'.thumb_func unused\n' if thumb else b''
                (root / paths[0]).write_bytes((audio / 'float_to_s16_neon.S').read_bytes() +
                                             b'\n.globl unused\n' + tag + b'unused:\n    bx lr\n')
                (root / paths[1]).write_bytes((audio / 's16_to_float_neon.S').read_bytes())
                short, untouched = [isa._assemble(root, path, variant, root) for path in paths]
                code, _, _, _, entries = isa._decode(short)
                short['runs'] = [_audio(entries[0], code, 8, thumb=thumb)]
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
