"""Clang controls for address macro attribution, run outside unit profiles."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import native


class AddressMacros(unittest.TestCase):
    def test_one_hit_does_not_cover_another_expansion_or_consumer(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            header = root / 'address.h'
            header.write_text('#define OFFSET(a) ((a & 0xff) >> 2)\n')
            (root / 'flags.h').write_text('#define ACTIVE(flags) ((flags) & 1)\n')
            code = root / 'register.c'
            code.write_text('''#include "address.h"
#include "flags.h"
int read_reg(unsigned address, int enabled) {
    if (ACTIVE(enabled)) return OFFSET(address);
    return -1;
}
int write_reg(unsigned address) { return OFFSET(address); }
int permitted(int active, int writable) { return active && writable; }
int main(void) { return read_reg(0x10c, 1) != 3 || permitted(1, 0); }
''')
            untouched = root / 'unused.c'
            untouched.write_text('int other(void) { return 42; }\n')
            binary = root / 'unit'
            profile = root / 'raw.profraw'
            merged = root / 'merged.profdata'
            subprocess.run([native._tool('clang'), '-O0', '-g', '-fcoverage-mapping',
                            '-fprofile-instr-generate', code, untouched, '-o', binary], check=True)
            subprocess.run([binary], env=dict(os.environ, LLVM_PROFILE_FILE=str(profile)), check=True)
            subprocess.run([native._tool('llvm-profdata'), 'merge', '-sparse', profile, '-o', merged], check=True)
            report = json.loads(subprocess.check_output([native._tool('llvm-cov'), 'export', binary,
                                                         f'-instr-profile={merged}']))['data'][0]
            files = {Path(f['filename']).name: f for f in report['files']}
            self.assertEqual(files['unused.c']['summary']['functions']['covered'], 0)
            # Normalize the untouched file with its own AST: its executable
            # line and function must remain present at zero hits, not vanish.
            untouched_ast = json.loads(subprocess.check_output(
                [native._tool('clang'), '-fsyntax-only', '-Xclang', '-ast-dump=json', untouched]))
            untouched_bodies = native._ast_sites(untouched_ast, untouched.read_bytes(),
                                                 untouched.name)
            untouched_points = native._normalize_file(
                files[untouched.name], untouched_bodies, report, untouched.read_bytes())
            self.assertEqual([(p[0], p[-1]) for p in untouched_points['lines']], [(1, 0)])
            self.assertEqual([(p[4], p[-1]) for p in untouched_points['functions']],
                             [('other', 0)])
            ast = json.loads(subprocess.check_output([native._tool('clang'), '-fsyntax-only',
                                                      '-Xclang', '-ast-dump=json', code]))
            def decisions():
                bodies = native._ast_sites(ast, code.read_bytes(), code.name)
                return native._normalize_file(files[code.name], bodies, report, code.read_bytes())['branches']

            self.assertEqual(sorted((p[0], p[4].split(':')[-1], p[-1]) for p in decisions() if p[0] == 4),
                             [(4, 'false', 0), (4, 'true', 1)])
            self.assertEqual([(p[4], p[-1]) for p in decisions() if p[0] == 8],
                             [('permitted:true', 1), ('permitted:false', 0),
                              ('permitted:true', 0), ('permitted:false', 1)])
            expansion, = [e for e in files[code.name]['expansions'] if e['branches']]
            expansion['branches'].clear()
            with self.assertRaisesRegex(ValueError, 'Incomplete'):
                decisions()
            args = (header.read_bytes(), code.read_bytes(), files['address.h'], report)
            points = native._address_macros(*args)['lines']
            self.assertEqual({p[4].split(':')[0]: p[-1] for p in points}, {'read_reg': 1, 'write_reg': 0})
            report['functions'] = [f for f in report['functions'] if f['name'] != 'write_reg']
            with self.assertRaisesRegex(ValueError, 'Missing'):
                native._address_macros(*args)


class DirectiveLines(unittest.TestCase):
    SOURCE = '''#define TWICE(x) ((x) + (x))
int pick(int x) {
    if (x) {
#ifdef GUARDED
        return TWICE(4);
#endif
        return 2;
    }
    return 0;
}
int untouched(int x) {
#ifdef GUARDED
    return 3;
#endif
    return 4;
}
int main(void) { return pick(1) != PICK_RESULT; }
'''

    def normalized(self, work, *defines):
        root = Path(work)
        code = root / 'control.c'
        code.write_text(self.SOURCE)
        binary, profile = root / 'unit', root / 'raw.profraw'
        merged = root / 'merged.profdata'
        subprocess.run([native._tool('clang'), '-O0', '-g', '-fcoverage-mapping',
                        '-fprofile-instr-generate', *defines, code, '-o', binary], check=True)
        subprocess.run([binary], env=dict(os.environ, LLVM_PROFILE_FILE=str(profile)), check=True)
        subprocess.run([native._tool('llvm-profdata'), 'merge', '-sparse', profile, '-o', merged], check=True)
        report = json.loads(subprocess.check_output([native._tool('llvm-cov'), 'export', binary,
                                                     f'-instr-profile={merged}']))['data'][0]
        file = {Path(f['filename']).name: f for f in report['files']}[code.name]
        ast = json.loads(subprocess.check_output([native._tool('clang'), '-fsyntax-only',
                                                  '-Xclang', '-ast-dump=json', *defines, code]))
        bodies = native._ast_sites(ast, code.read_bytes(), code.name)
        return native._normalize_file(file, bodies, report, code.read_bytes()), file

    def line_of(self, text):
        return self.SOURCE.splitlines().index(text) + 1

    def test_segmentless_directives_excluded_code_and_zero_sites_kept(self):
        with tempfile.TemporaryDirectory() as work:
            points, _ = self.normalized(work, '-DPICK_RESULT=2')
            lines = {p[0]: p[-1] for p in points['lines']}
            for text in ('#ifdef GUARDED', '#endif'):
                self.assertNotIn(self.line_of(text), lines)
            self.assertGreater(lines[self.line_of('        return 2;')], 0)
            # Untouched code is a zero-hit site, not an excluded directive.
            self.assertEqual(lines[self.line_of('    return 4;')], 0)
            self.assertEqual([p[-1] for p in points['functions']
                              if p[4] == 'untouched'], [0])
            # The one-sided branch keeps its untaken false edge.
            edges = {(p[4].split(':')[-1], p[-1]) for p in points['branches']
                     if p[4].startswith('pick:')}
            self.assertEqual(edges, {('true', 1), ('false', 0)})

    def test_segmented_macro_definition_line_kept(self):
        with tempfile.TemporaryDirectory() as work:
            points, file = self.normalized(work, '-DGUARDED', '-DPICK_RESULT=8')
            lines = {p[0]: p[-1] for p in points['lines']}
            self.assertGreater(lines[self.line_of('        return TWICE(4);')], 0)
            # The definition carries expansion segments, so it is not a
            # segment-less region-boundary artifact and stays reported.
            self.assertIn(self.line_of('#define TWICE(x) ((x) + (x))'),
                          {s[0] for s in file['segments']})
            self.assertIn(self.line_of('#define TWICE(x) ((x) + (x))'), lines)
            for text in ('#ifdef GUARDED', '#endif'):
                self.assertNotIn(self.line_of(text), lines)

    def test_line_points_wrap_through_excluded_directives(self):
        # A gap segment zeroes the wrapped count, the next entry raises it:
        # the directive between them is the only excluded line, and the
        # untaken code line after it keeps its zero count.
        segments = [[1, 1, 5, True, True, False], [2, 15, 0, True, False, True],
                    [4, 1, 0, True, True, False]]
        points, skipped = native._line_points(segments, 4, {3})
        self.assertEqual([(p[0], p[-1]) for p in points], [(1, 5), (2, 5), (4, 0)])
        self.assertEqual([(p[0], p[-1]) for p in skipped], [(3, 0)])
        points, skipped = native._line_points(segments, 4)
        self.assertEqual([(p[0], p[-1]) for p in points],
                         [(1, 5), (2, 5), (3, 0), (4, 0)])
        self.assertEqual(skipped, [])

    def test_directive_classification_ignores_comments_and_literals(self):
        source = (b'int f(void) {\n'
                  b'  /* comment\n'
                  b'#ifdef NOPE\n'
                  b'  */\n'
                  b'  const char *s = "abc\\\n'
                  b'#def";\n'
                  b'  return s[0];\n'
                  b'}\n'
                  b'#ifdef REAL\n'
                  b'#endif\n')
        self.assertEqual(native._directive_lines(source), {9, 10})
