"""Run directly on the shader runner; controls never enter coverage artifacts."""

from pathlib import Path
import sys
import tempfile
import unittest

from cases import CASES

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'tools/coverage'))
import shader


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
