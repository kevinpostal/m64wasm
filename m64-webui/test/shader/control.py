"""Run directly on the shader runner; controls never enter coverage artifacts."""

from pathlib import Path
import sys
import tempfile
import unittest

from cases import CASES

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'tools/coverage'))
import shader


def fetch_control(source):
    # All fragments must take the false arm, leaving both the write and the
    # uncalled helper uncovered, even with repeated calls to adjacent helpers.
    return source.replace('void main()', '''void unused()
{
    uint untouched = 1u;
}
void main()''').replace('pix = ivec2(', '''if (gl_FragCoord.y < 0.0)
        FragColor = uvec4(0);
    pix = ivec2(''')


class Controls(unittest.TestCase):
    def test_missing_sites_and_bad_readback(self):
        for variant, name, condition in (
            ('gles300', 'texture', 'position.w > 0.0'),
            ('vulkan-clear', 'indirect', 'gl_GlobalInvocationID.x < 20u'),
            ('vulkan-vi', 'blend', 'gl_VertexIndex < 3'),
            ('vulkan-vi', 'extract-8888', 'gl_GlobalInvocationID.x < 16u'),
        ):
            with self.subTest(variant=variant, name=name), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                out = root / 'out'
                out.mkdir()
                tests = root / shader.TEST
                tests.parent.mkdir(parents=True)
                tests.symlink_to(ROOT / shader.TEST, target_is_directory=True)
                expected, paths = CASES[variant][name]
                target = paths[0]
                vram = name.startswith('extract-')
                for path in paths:
                    source = (ROOT / path).read_text()
                    if path == target:
                        header, body = source.split('void main()', 1)
                        source = header + f'''void unused()
{{
    uint untouched = 9u;
}}
void main()
{{
    if ({condition})
{body}
}}
'''
                    (root / path).parent.mkdir(parents=True, exist_ok=True)
                    (root / path).write_text(source)
                if vram:
                    for filename in shader.VRAM_HEADERS:
                        header = Path(target).with_name(filename)
                        (root / header).write_bytes((ROOT / header).read_bytes())
                (root / 'unused.comp').write_text('#version 450\nvoid main()\n{\n    uint x = 1u;\n}\n')
                files = [*paths, 'unused.comp']
                shader.collect(root, out, files, variant)
                report = shader.normalize(root, out, files, variant)
                measured = report[target]
                functions = {point[4]: point[5] for point in measured['functions']}
                if vram:
                    # Four workgroups across four real specializations. The guard
                    # returns in 120 lanes per group, before the helper call.
                    self.assertEqual(functions, {'fetch_color': 32, 'unused': 0, 'main': 512})
                    self.assertEqual([p[5] for p in measured['branches']],
                                     [16, 16, 8, 8, 8, 24, 512, 0, 480, 32])
                    self.assertEqual(sum(p[5] == 0 for p in measured['statements']), 1)
                    self.assertEqual(sum(p[5] == 0 for p in measured['lines']), 2)
                else:
                    n = 20 if variant == 'vulkan-clear' else 3
                    self.assertEqual(functions, {'unused': 0, 'main': n})
                    self.assertEqual([p[5] for p in measured['statements'][:2]], [0, n])
                    self.assertEqual([p[5] for p in measured['lines'][:3]], [0, 0, n])
                    self.assertEqual([p[5] for p in measured['branches'][:2]], [n, 0])
                self.assertIn('unmeasured', report['unused.comp'])
                binary = out / f'{name}.probed.bin'
                raw = bytearray(binary.read_bytes())
                offset = 32 + len(expected)
                if vram:
                    # Copy a valid active trace onto the first out-of-bounds lane.
                    corrupt = raw.copy()
                    corrupt[offset + 32:offset + 40] = raw[offset:offset + 8]
                    binary.write_bytes(corrupt)
                    with self.assertRaisesRegex(ValueError, 'fetch/readback mismatch'):
                        shader.normalize(root, out, files, variant)
                    # These are all valid traces from the same active coordinate,
                    # including another 8888 invocation with a different AA bit.
                    for other in ('5551', 'blank', 'scaled'):
                        sibling = (out / f'extract-{other}.probed.bin').read_bytes()
                        corrupt = raw.copy()
                        corrupt[offset:offset + 8] = sibling[offset:offset + 8]
                        binary.write_bytes(corrupt)
                        with self.assertRaisesRegex(ValueError, 'wrong VI specialization'):
                            shader.normalize(root, out, files, variant)
                    binary.write_bytes(raw)
                    for mode in ('original', 'probed'):
                        image = out / f'{name}.{mode}.bin'
                        good = image.read_bytes()
                        bad = bytearray(good)
                        bad[32] ^= 1
                        image.write_bytes(bad)
                        with self.assertRaisesRegex(ValueError, 'incorrect GPU output'):
                            shader.normalize(root, out, files, variant)
                        image.write_bytes(good)
                    raw[offset + 4:offset + 8] = bytes(4)  # Lose the second trace word.
                else:
                    raw[offset] ^= 1  # Impossible hit in unused().
                binary.write_bytes(raw)
                with self.assertRaises(ValueError):
                    shader.normalize(root, out, files, variant)

    def test_divot_call_counts_and_missing_edges(self):
        for variant, name in [('vulkan-vi', 'divot'), ('vulkan-vi-fetch-bug', 'divot-fetch')]:
            with self.subTest(variant=variant), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                out = root / 'out'
                out.mkdir()
                tests = root / shader.TEST
                tests.parent.mkdir(parents=True)
                tests.symlink_to(ROOT / shader.TEST, target_is_directory=True)
                expected, paths = CASES[variant][name]
                vert, frag = paths
                (root / frag).parent.mkdir(parents=True)
                for path in (vert, str(Path(frag).with_name('vi_debug.h'))):
                    (root / path).write_bytes((ROOT / path).read_bytes())
                text = (ROOT / frag).read_text()
                text = text.replace('void main()', '''void unused()
{
    uint untouched = 9u;
}
void main()''').replace('ivec2 pix =', '''if (gl_FragCoord.x < 0.0)
        FragColor = uvec4(0);
    ivec2 pix =''')
                (root / frag).write_text(text)
                files = [vert, frag, 'unused.frag']
                (root / 'unused.frag').write_text('#version 450\nvoid main()\n{\n}\n')
                shader.collect(root, out, files, variant)
                result = shader.normalize(root, out, files, variant)
                self.assertIn('unmeasured', result['unused.frag'])
                hits = {p[4]: p[5] for p in result[frag]['functions']}
                self.assertEqual(hits['unused'], 0)
                self.assertEqual(hits['main'], 4)
                self.assertEqual(hits['median3'], 15 if name == 'divot-fetch' else 9)
                self.assertEqual(hits['swap'], 19 if name == 'divot-fetch' else 13)
                self.assertEqual([p[5] for p in result[frag]['branches'][6:8]], [0, 4])
                path = out / f'{name}.probed.bin'
                raw = bytearray(path.read_bytes())
                offset = 32 + len(expected) + 12  # digest, color attachments, vertex trace
                raw[offset] ^= 1  # add or remove one swap invocation
                path.write_bytes(raw)
                with self.assertRaisesRegex(ValueError, 'Inconsistent divot call count'):
                    shader.normalize(root, out, files, variant)

    def test_fetch_specialization_and_nested_loops(self):
        for variant, name in [('vulkan-vi', 'fetch'), ('vulkan-vi-fetch-bug', 'fetch-bug')]:
            with self.subTest(variant=variant), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                out = root / 'out'
                out.mkdir()
                tests = root / shader.TEST
                tests.parent.mkdir(parents=True)
                tests.symlink_to(ROOT / shader.TEST, target_is_directory=True)
                expected, (vert, frag) = CASES[variant][name]
                dual = name == 'fetch-bug'
                copied = root / frag
                copied.parent.mkdir(parents=True)
                headers = [str(Path(frag).with_name(h)) for h in ('small_types.h', 'vi_status.h', 'vi_debug.h')]
                for path in (vert, *headers):
                    (root / path).write_bytes((ROOT / path).read_bytes())
                source = (ROOT / frag).read_text()
                unused = source[:source.index('void main()')].count('\n') + 1
                copied.write_text(fetch_control(source))
                (root / 'unused.frag').write_text('#version 450\nvoid main()\n{\n}\n')
                files = [vert, frag, *headers, 'unused.frag']
                shader.collect(root, out, files, variant)
                result = shader.normalize(root, out, files, variant)
                for path in (*headers, 'unused.frag'):
                    self.assertIn('unmeasured', result[path])
                report = result[frag]
                self.assertEqual({p[4]: p[5] for p in report['functions']}, {
                    'fetch_color_offset': 54 if dual else 50,
                    'check_neighbor': 32 if dual else 24, 'unused': 0, 'main': 8,
                })
                self.assertEqual([p[5] for p in report['branches']],
                                 ([26, 6] if dual else [20, 4]) + [0, 8, 4, 4, 2, 2, 4, 2, 12, 4])
                self.assertEqual([p[5] for p in report['statements'] if p[4] in ('init', 'test', 'step')],
                                 [2, 6, 4, 4, 16, 12])
                self.assertEqual([p[0] for p in report['lines'] if not p[5]], [unused, unused + 2, unused + 7])
                # A complete, structurally valid trace for the same coordinate
                # with dither disabled must not satisfy the enabled draw.
                image = out / f'{name}-dither.probed.bin'
                good = image.read_bytes()
                offset = 32 + len(expected) + 12  # digest, attachments, vertex trace
                other = (out / f'{name}.probed.bin').read_bytes()
                image.write_bytes(good[:offset] + other[offset:])
                with self.assertRaisesRegex(ValueError, 'wrong VI fetch path'):
                    shader.normalize(root, out, files, variant)
                # Remove a loop exit in the first full-coverage fragment.
                mapped = shader.ViFilter(copied, dual)
                inner = next(init for init, trips in mapped.trips.items() if trips == 3)
                exit_bit = mapped.loops[inner][2]
                bad = bytearray(good)
                bad[offset + 4 * (2 * mapped.stride + exit_bit.bit_length() - 1)] = 0
                image.write_bytes(bad)
                with self.assertRaisesRegex(ValueError, 'dither loop counters'):
                    shader.normalize(root, out, files, variant)
                image.write_bytes(good)
                for mode in ('original', 'probed'):
                    binary = out / f'{name}-dither.{mode}.bin'
                    data = binary.read_bytes()
                    bad = bytearray(data)
                    bad[32 + len(expected) - 2] ^= 1
                    binary.write_bytes(bad)
                    with self.assertRaisesRegex(ValueError, 'incorrect GPU output'):
                        shader.normalize(root, out, files, variant)
                    binary.write_bytes(data)

    def test_fetch_unmapped_code(self):
        _, (_, frag) = CASES['vulkan-vi']['fetch']
        src = ROOT / frag
        with tempfile.TemporaryDirectory() as tmp:
            copied = Path(tmp) / src.name
            for h in ('small_types.h', 'vi_status.h', 'vi_debug.h'):
                copied.with_name(h).write_bytes(src.with_name(h).read_bytes())
            text = src.read_text()
            for edit in ('break;', 'continue;', 'if (x == 0 && y == 0)\n                    break;'):
                copied.write_text(text.replace('ivec3 col =', edit + '\n                ivec3 col ='))
                with self.assertRaisesRegex(ValueError, 'Unmapped expression'):
                    shader.ViFilter(copied, False)
            for edit in ('return;', 'x += 1;'):
                copied.write_text(text.replace('ivec3 col =', edit + '\n                ivec3 col ='))
                with self.assertRaisesRegex(ValueError, 'Unmapped dither loop control'):
                    shader.ViFilter(copied, False)
            copied.write_text(text)
            header = copied.with_name('vi_status.h')
            header.write_text(header.read_text() + '\nvoid unmeasured() {}\n')
            with self.assertRaisesRegex(ValueError, 'Unreviewed GLSL include'):
                shader.ViFilter(copied, True)

    def test_scale_specialization_and_serrate(self):
        for variant, name, dither_name, partial_name in (
                ('vulkan-vi', 'scale', 'scale-gammadither', 'scale-partial'),
                ('vulkan-vi-fetch-bug', 'scale-fetch', 'scale-fetch-gammadither', 'scale-fetch-partial')):
            with self.subTest(variant=variant), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                out = root / 'out'
                out.mkdir()
                tests = root / shader.TEST
                tests.parent.mkdir(parents=True)
                tests.symlink_to(ROOT / shader.TEST, target_is_directory=True)
                expected, (vert, frag) = CASES[variant][name]
                copied = root / frag
                copied.parent.mkdir(parents=True)
                headers = [str(Path(frag).with_name(h)) for h in
                           ('small_types.h', 'vi_status.h', 'vi_debug.h', 'noise.h')]
                for path in (vert, *headers):
                    (root / path).write_bytes((ROOT / path).read_bytes())
                source = (ROOT / frag).read_text()
                unused_line = source[:source.index('void main()')].count('\n') + 3
                copied.write_text(source.replace('void main()', '''void unused()
{
    uint untouched = 9u;
}
void main()''').replace('ivec2 coord =', '''if (gl_FragCoord.x < 0.0)
        FragColor = vec4(0);
    ivec2 coord ='''))
                (root / 'unused.frag').write_text('#version 450\nvoid main()\n{\n}\n')
                files = [vert, frag, *headers, 'unused.frag']
                shader.collect(root, out, files, variant)
                result = shader.normalize(root, out, files, variant)
                for path in (*headers, 'unused.frag'):
                    self.assertIn('unmeasured', result[path])
                report = result[frag]
                # Six cases, four lanes each: AA lerps only in the AA case,
                # integer_gamma only in the two gamma-enable cases.
                self.assertEqual({p[4]: p[5] for p in report['functions']}, {
                    'vi_lerp': 12, 'integer_gamma': 8, 'unused': 0, 'main': 24})
                lines = copied.read_text().splitlines()
                serrate_line = next(i + 1 for i, line in enumerate(lines) if 'registers.serrate_mask' in line)
                self.assertEqual([p[5] for p in report['branches'] if p[0] == serrate_line], [2, 22])
                if variant == 'vulkan-vi-fetch-bug':
                    # y_add=512 in the AA case makes the y=1 lanes take the
                    # bug arm (2); every other live lane is false (20).
                    bug_line = next(i + 1 for i, line in enumerate(lines) if 'prev_y &&' in line)
                    self.assertEqual([p[5] for p in report['branches'] if p[0] == bug_line], [2, 20])
                guard_line = next(i + 1 for i, line in enumerate(lines) if 'FragColor = vec4(0);' in line)
                self.assertEqual([p[5] for p in report['statements'] if p[0] in (guard_line, unused_line)], [0, 0])
                offset = 32 + len(expected) + 12  # digest, attachments, vertex trace
                # A gamma-dither trace must not satisfy the partial case.
                image = out / f'{dither_name}.probed.bin'
                good = image.read_bytes()
                other = (out / f'{partial_name}.probed.bin').read_bytes()
                image.write_bytes(good[:offset] + other[offset:])
                with self.assertRaisesRegex(ValueError, 'wrong VI scale path'):
                    shader.normalize(root, out, files, variant)
                image.write_bytes(good)
                # One stray vi_lerp entry in a plain lane breaks call counts.
                path = out / f'{name}.probed.bin'
                raw = bytearray(path.read_bytes())
                raw[offset] ^= 1
                path.write_bytes(raw)
                with self.assertRaisesRegex(ValueError, 'Inconsistent scale call count'):
                    shader.normalize(root, out, files, variant)

    def test_scale_unmapped_code(self):
        _, (_, frag) = CASES['vulkan-vi']['scale']
        src = ROOT / frag
        with tempfile.TemporaryDirectory() as tmp:
            copied = Path(tmp) / src.name
            for h in ('small_types.h', 'vi_status.h', 'vi_debug.h', 'noise.h'):
                copied.with_name(h).write_bytes(src.with_name(h).read_bytes())
            text = src.read_text()
            bug_condition = 'if (coord.y != 0 && base_coord.y == prev_y && base_coord.y != next_y)'
            for edited, pattern in (
                    (text.replace('discard;', 'break;'), 'Unmapped expression'),
                    (text.replace(bug_condition, 'if (x && y)'), 'Unmapped expression'),
                    (text.replace('texelFetch(uGammaTable, int(color.r)).r,',
                                  'texelFetch(uGammaTable, int(color.g)).r,'), 'scale gamma row'),
                    (text.replace('layout(constant_id = 2) const bool FETCH_BUG = false;',
                                  'layout(constant_id = 2) const bool FETCH_BUG;'), 'Unsupported shader function')):
                copied.write_text(edited)
                with self.assertRaisesRegex(ValueError, pattern):
                    shader.ViScale(copied, True)
            copied.write_text(text)
            shader.ViScale(copied, True)
            shader.ViScale(copied, False)
            header = copied.with_name('noise.h')
            header.write_text(header.read_text() + '\nvoid unmeasured() {}\n')
            with self.assertRaisesRegex(ValueError, 'Unreviewed GLSL include'):
                shader.ViScale(copied, True)

    def test_upscale_trace(self):
        variant = 'vulkan-upscale'
        for phase, helper in (('pre', 'update_rdram'), ('post', 'copy_rdram')):
            with self.subTest(phase=phase), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                out = root / 'out'
                out.mkdir()
                tests = root / shader.TEST
                tests.parent.mkdir(parents=True)
                tests.symlink_to(ROOT / shader.TEST, target_is_directory=True)
                name = f'upscale-{phase}-16'
                expected, paths = CASES[variant][name]
                target = paths[0]
                src = ROOT / target
                copied = root / target
                copied.parent.mkdir(parents=True)
                for header in ('small_types.h', 'fb_formats.h'):
                    copied.with_name(header).write_bytes(src.with_name(header).read_bytes())
                # Keep these controls in scratch. Only lanes 0..7 run, and
                # the unused helper must not acquire hits.
                source = src.read_text().replace('void main()', '''void unused()
{
    uint untouched = 1u;
}
void main()''').replace('if (index >= registers.num_pixels)', '''if (index >= 8u)
        return;
    if (index >= registers.num_pixels)''')
                copied.write_text(source)
                shader.collect(root, out, paths, variant)
                report = shader.normalize(root, out, paths, variant)[target]
                hits = {p[4]: p[5] for p in report['functions']}
                self.assertEqual(hits, {'unused': 0, 'main': 24, f'{helper}_8': 4,
                                        f'{helper}_16': 8, f'{helper}_32': 4})
                self.assertEqual(sum(p[5] == 0 for p in report['statements']), 2)
                self.assertEqual(sum(p[5] == 0 for p in report['lines']), 3)
                self.assertEqual([p[5] for p in report['branches'] if p[4].startswith('case ')], [4, 4, 4])
                self.assertEqual([p[5] for p in report['branches'][-9:]], [0, 24, 12, 12, 4, 4, 4, 4, 8])
                binary = out / f'{name}.probed.bin'
                raw = binary.read_bytes()
                offset = 32 + len(expected)
                mapped = shader.UpscaleDomain(copied)
                lane = mapped.stride * 4
                other = (out / f'upscale-{phase}-8.probed.bin').read_bytes()
                bad = bytearray(raw)
                bad[offset:offset + lane] = other[offset:offset + lane]
                binary.write_bytes(bad)
                with self.assertRaisesRegex(ValueError, 'wrong upscale specialization'):
                    shader.normalize(root, out, paths, variant)
                if phase == 'pre':
                    for label, counts, expr in (('init', [3, 7, 3], 'int i = 0'),
                                                ('test', [15, 35, 15], 'i < NUM_SAMPLES'),
                                                ('step', [12, 28, 12], 'i++')):
                        sites = [p for p in report['statements'] if p[4] == label]
                        self.assertEqual([p[5] for p in sites], counts)
                        for line, start, end_line, end, _, _ in sites:
                            self.assertEqual(line, end_line)
                            self.assertEqual(source.splitlines()[line - 1][start:end], expr)
                    # Lane 0 enters the second loop. Losing one exit probe
                    # must fail even when all sample outputs are correct.
                    exit_bit = list(mapped.loops.values())[1][2]
                    bad = bytearray(raw)
                    bad[offset + 4 * (exit_bit.bit_length() - 1)] ^= 1
                    binary.write_bytes(bad)
                    with self.assertRaisesRegex(ValueError, 'sample loop counters'):
                        shader.normalize(root, out, paths, variant)
                binary.write_bytes(raw)
                for mode in ('original', 'probed'):
                    image = out / f'{name}.{mode}.bin'
                    good = image.read_bytes()
                    bad = bytearray(good)
                    bad[31 + len(expected)] ^= 1
                    image.write_bytes(bad)
                    with self.assertRaisesRegex(ValueError, 'incorrect GPU output'):
                        shader.normalize(root, out, paths, variant)
                    image.write_bytes(good)

    def test_upscale_unmapped_flow(self):
        _, (path,) = CASES['vulkan-upscale']['upscale-pre-8']
        src = ROOT / path
        with tempfile.TemporaryDirectory() as tmp:
            copied = Path(tmp) / src.name
            header = copied.with_name('small_types.h')
            header.write_bytes(src.with_name('small_types.h').read_bytes())
            source = src.read_text()
            for old, new in [('break;', ''), ('i++', 'i += 2'), ('i < NUM_SAMPLES', 'i < 4 && i < NUM_SAMPLES'),
                             ('vram_upscaled8.elems', 'return;\n            vram_upscaled8.elems')]:
                copied.write_text(source.replace(old, new, 1))
                with self.subTest(change=new), self.assertRaises(ValueError):
                    shader.UpscaleDomain(copied)
            copied.write_text(source)
            header.write_bytes(header.read_bytes() + b'\nvoid ignored() {}\n')
            with self.assertRaisesRegex(ValueError, 'Unreviewed GLSL include'):
                shader.UpscaleDomain(copied)

    def test_vram_include_mapping(self):
        _, (target,) = CASES['vulkan-vi']['extract-8888']
        src = (ROOT / target).read_bytes()
        headers = (ROOT / target).parent
        with tempfile.TemporaryDirectory() as tmp:
            scratch = Path(tmp)
            for filename in shader.VRAM_HEADERS:
                (scratch / filename).write_bytes((headers / filename).read_bytes())
            for filename in shader.VRAM_HEADERS:
                with self.subTest(header=filename):
                    original = (headers / filename).read_bytes()
                    (scratch / filename).write_bytes(original + b'\nvoid ignored() {}\n')
                    with self.assertRaisesRegex(ValueError, 'Unreviewed GLSL include'):
                        shader.Shader(src, 'comp', False, scratch)
                    (scratch / filename).write_bytes(original)
        with self.assertRaisesRegex(ValueError, 'Unmapped GLSL macro'):
            shader.Shader(src.replace(b'7u;', b'U8_C(7);'), 'comp', False, headers)
        with self.assertRaisesRegex(ValueError, 'Repeated or recursive'):
            call = b'uvec4 col = fetch_color(coord);'
            repeated = call + b'\nif (FETCH_AA)\n{\n' + call + b'\n}'
            shader.Shader(src.replace(call, repeated), 'comp', False, headers)

    def test_unmapped_control_flow(self):
        for statement in ('if (x && y)', 'while (x)', 'a = x ? y : z;', 'a = helper(x);', '#define X 1'):
            source = f'#version 450\nvoid main()\n{{\n{statement}\na = 1;\n}}'.encode()
            with self.subTest(statement=statement), self.assertRaises(ValueError):
                shader.Shader(source, 'comp', False)


if __name__ == '__main__':
    unittest.main()
