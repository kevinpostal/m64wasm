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
        ):
            with self.subTest(variant=variant), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                out = root / 'out'
                out.mkdir()
                tests = root / shader.TEST
                tests.parent.mkdir(parents=True)
                tests.symlink_to(ROOT / shader.TEST, target_is_directory=True)
                expected, paths = CASES[variant][name]
                target = paths[0]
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
                (root / 'unused.comp').write_text('#version 450\nvoid main()\n{\n    uint x = 1u;\n}\n')
                files = [*paths, 'unused.comp']
                shader.collect(root, out, files, variant)
                report = shader.normalize(root, out, files, variant)
                measured = report[target]
                n = 20 if variant == 'vulkan-clear' else 3
                self.assertEqual({point[4]: point[5] for point in measured['functions']}, {'unused': 0, 'main': n})
                self.assertEqual([p[5] for p in measured['statements'][:2]], [0, n])
                self.assertEqual([p[5] for p in measured['lines'][:3]], [0, 0, n])
                self.assertEqual([p[5] for p in measured['branches'][:2]], [n, 0])
                self.assertIn('unmeasured', report['unused.comp'])
                binary = out / f'{name}.probed.bin'
                raw = bytearray(binary.read_bytes())
                raw[32 + len(expected)] ^= 1  # Impossible hit in unused().
                binary.write_bytes(raw)
                with self.assertRaises(ValueError):
                    shader.normalize(root, out, files, variant)

    def test_unmapped_control_flow(self):
        for statement in ('if (x && y)', 'while (x)', 'a = x ? y : z;', 'a = helper(x);', '#define X 1'):
            source = f'#version 450\nvoid main()\n{{\n{statement}\na = 1;\n}}'.encode()
            with self.subTest(statement=statement), self.assertRaises(ValueError):
                shader.Shader(source, 'comp', False)


if __name__ == '__main__':
    unittest.main()
