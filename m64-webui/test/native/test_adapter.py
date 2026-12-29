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


class SystemMacroArguments(unittest.TestCase):
    def test_system_macro_argument_ternary_has_no_branch_but_plain_one_does(self):
        # A user ternary passed as an argument to a macro spelled in a
        # system header (fortified strlcpy on macOS) gets no LLVM branch
        # record and must not be an AST obligation; the same ternary in
        # plain code, and a condition from a project-header macro, remain
        # obligations with both edges mapped.
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            (root / 'usr' / 'include').mkdir(parents=True)
            (root / 'usr' / 'include' / 'fake_copy.h').write_text(
                'void real_copy(char *dst, const char *src, unsigned long size);\n'
                '#define COPY(dst, src, size) real_copy((dst), (src), (size))\n')
            (root / 'proj.h').write_text('#define ACTIVE(v) ((v) & 1)\n')
            code = root / 'control.c'
            code.write_text('''#include <fake_copy.h>
#include "proj.h"
void real_copy(char *dst, const char *src, unsigned long size)
{
    for (unsigned long i = 0; i < size; i++)
        dst[i] = src[i];
}
int pick(const char *home, int use_home)
{
    char buf[1] = "";
    COPY(buf, use_home ? home : "", sizeof(buf));
    return buf[0];
}
int plain(const char *home, int use_home) { return use_home ? home[0] : 0; }
int gated(int value) { if (ACTIVE(value)) return 1; return 0; }
int main(void)
{
    const char *home = "x";
    return pick(home, 1) != 'x' || plain(home, 0) != 0
        || gated(1) != 1 || gated(0) != 0;
}
''')
            binary, profile, merged = root / 'unit', root / 'raw.profraw', root / 'merged.profdata'
            system = ['-isystem', str(root / 'usr' / 'include')]
            subprocess.run([native._tool('clang'), '-O0', '-g', '-fcoverage-mapping',
                            '-fprofile-instr-generate', *system, code, '-o', binary], check=True)
            subprocess.run([binary], env=dict(os.environ, LLVM_PROFILE_FILE=str(profile)), check=True)
            subprocess.run([native._tool('llvm-profdata'), 'merge', '-sparse', profile, '-o', merged], check=True)
            report = json.loads(subprocess.check_output(
                [native._tool('llvm-cov'), 'export', binary, f'-instr-profile={merged}']))['data'][0]
            file = {Path(f['filename']).name: f for f in report['files']}[code.name]
            ast = json.loads(subprocess.check_output(
                [native._tool('clang'), '-fsyntax-only', '-Xclang', '-ast-dump=json', *system, code]))
            bodies = native._ast_sites(ast, code.read_bytes(), code.name)
            copy_line = code.read_text().splitlines().index(
                '    COPY(buf, use_home ? home : "", sizeof(buf));') + 1
            self.assertFalse(any(site[0] == copy_line for site in bodies['pick'][1]))
            plain_line = code.read_text().splitlines().index(
                'int plain(const char *home, int use_home) { return use_home ? home[0] : 0; }') + 1
            self.assertTrue(any(site[0] == plain_line for site in bodies['plain'][1]))
            # Normalization must succeed (the macro-argument ternary is not
            # unmapped), while plain and project-macro conditions keep
            # both mapped edges.
            points = native._normalize_file(file, bodies, report, code.read_bytes())
            plain_edges = {p[4].split(':')[-1] for p in points['branches']
                           if 'plain' in p[4].split(':')}
            self.assertEqual(plain_edges, {'true', 'false'})
            gated_edges = {p[4].split(':')[-1] for p in points['branches']
                           if 'gated' in p[4].split(':')}
            self.assertEqual(gated_edges, {'true', 'false'})

    def test_whole_system_condition_skipped_but_user_operator_kept(self):
        # glibc isspace: the whole while condition is spelled in a system
        # header macro, so LLVM emits no branch for it. errno: the == is
        # user code on a system macro operand, and LLVM does emit one.
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            (root / 'usr' / 'include').mkdir(parents=True)
            (root / 'usr' / 'include' / 'fake_ctype.h').write_text(
                'int *fake_errno(void);\n'
                '#define ISX(c) ((((c) & 0xff) != 0))\n'
                '#define ERRNO_LIKE (*fake_errno())\n'
                '#define ERRVAL 17\n')
            code = root / 'control.c'
            code.write_text('''#include <fake_ctype.h>
int *fake_errno(void) { static int value; return &value; }
int count_x(const char *s) { int n = 0; while (ISX(*s)) { n++; s++; } return n; }
int count_y(const char *s) { int n = 0; while (*s) { n++; s++; } return n; }
int check_errno(void) { if (ERRNO_LIKE == 0) return 1; return 0; }
int check_errno_val(void) { if (ERRNO_LIKE == ERRVAL) return 1; return 0; }
int check_errno_ternary(void) { return ERRNO_LIKE == ERRVAL ? 1 : 0; }
int main(void)
{
    return count_x("ab") != 2 || count_y("ab") != 2 || check_errno() != 1
        || check_errno_val() != 0 || check_errno_ternary() != 0;
}
''')
            system = ['-isystem', str(root / 'usr' / 'include')]
            binary, profile, merged = root / 'unit', root / 'raw.profraw', root / 'merged.profdata'
            subprocess.run([native._tool('clang'), '-O0', '-g', '-fcoverage-mapping',
                            '-fprofile-instr-generate', *system, code, '-o', binary], check=True)
            subprocess.run([binary], env=dict(os.environ, LLVM_PROFILE_FILE=str(profile)), check=True)
            subprocess.run([native._tool('llvm-profdata'), 'merge', '-sparse', profile, '-o', merged], check=True)
            report = json.loads(subprocess.check_output(
                [native._tool('llvm-cov'), 'export', binary, f'-instr-profile={merged}']))['data'][0]
            file = {Path(f['filename']).name: f for f in report['files']}[code.name]
            ast = json.loads(subprocess.check_output(
                [native._tool('clang'), '-fsyntax-only', '-Xclang', '-ast-dump=json', *system, code]))
            bodies = native._ast_sites(ast, code.read_bytes(), code.name)
            lines = code.read_text().splitlines()
            while_line = next(i + 1 for i, l in enumerate(lines) if 'ISX' in l)
            self.assertFalse(any(site[0] == while_line for site in bodies['count_x'][1]))
            plain_line = next(i + 1 for i, l in enumerate(lines) if 'count_y' in l and 'while' in l)
            self.assertTrue(any(site[0] == plain_line for site in bodies['count_y'][1]))
            points = native._normalize_file(file, bodies, report, code.read_bytes())
            errno_edges = {p[4].split(':')[-1] for p in points['branches']
                           if 'check_errno' in p[4].split(':')}
            self.assertEqual(errno_edges, {'true', 'false'})
            # Both spelled ends in the system header (ERRVAL), yet the user
            # == spans real tokens: the branch is emitted and kept.
            val_edges = {p[4].split(':')[-1] for p in points['branches']
                         if 'check_errno_val' in p[4].split(':')}
            self.assertEqual(val_edges, {'true', 'false'})
            ternary_edges = {p[4].split(':')[-1] for p in points['branches']
                             if 'check_errno_ternary' in p[4].split(':')}
            self.assertEqual(ternary_edges, {'true', 'false'})


class MultiLineMacroExpansion(unittest.TestCase):
    def test_multiline_macro_definition_span_reconciles(self):
        # A multi-line macro defined in the same file, instantiated by two
        # functions: LLVM's summary excludes the whole definition span
        # (outside every body), while segment-less continuation lines
        # inside bodies remain counted. The definition lines stay in the
        # report with summed instance counts (1 + 2).
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            code = root / 'control.c'
            code.write_text('''#define TWICE(a, b) \\
    (((a) & 0xff) + \\
     (((b) & 0xff) << 8))
int first(int x) { return TWICE(x, 1) +
    x; }
int second(int x) { return TWICE(x, 2); }
int main(void) { return first(3) != 262 || second(4) != 516 || second(4) != 516; }
''')
            binary, profile, merged = root / 'unit', root / 'raw.profraw', root / 'merged.profdata'
            subprocess.run([native._tool('clang'), '-O0', '-g', '-fcoverage-mapping',
                            '-fprofile-instr-generate', code, '-o', binary], check=True)
            subprocess.run([binary], env=dict(os.environ, LLVM_PROFILE_FILE=str(profile)), check=True)
            subprocess.run([native._tool('llvm-profdata'), 'merge', '-sparse', profile, '-o', merged], check=True)
            report = json.loads(subprocess.check_output(
                [native._tool('llvm-cov'), 'export', binary, f'-instr-profile={merged}']))['data'][0]
            file = {Path(f['filename']).name: f for f in report['files']}[code.name]
            self.assertEqual(file['summary']['lines'], {'count': 4, 'covered': 4, 'percent': 100.0})
            ast = json.loads(subprocess.check_output(
                [native._tool('clang'), '-fsyntax-only', '-Xclang', '-ast-dump=json', code]))
            bodies = native._ast_sites(ast, code.read_bytes(), code.name)
            points = native._normalize_file(file, bodies, report, code.read_bytes())
            self.assertEqual({p[0]: p[-1] for p in points['lines']},
                             {2: 3, 3: 3, 4: 1, 5: 1, 6: 2, 7: 1})
            # Deleting the definition-span segments must fail closed: the
            # expansion regions still demand lines 2-3 at summed hits.
            broken = {**file, 'segments': [s for s in file['segments'] if s[0] not in (2, 3)]}
            fresh = native._ast_sites(ast, code.read_bytes(), code.name)
            with self.assertRaisesRegex(ValueError, 'Inconsistent macro expansion counts'):
                native._normalize_file(broken, fresh, report, code.read_bytes())

    def test_header_macro_instantiated_by_other_file(self):
        # The macro definition lives in a header whose only function is an
        # inline helper; the macro is instantiated by .c functions in the
        # TU. LLVM's header summary counts only the helper body lines.
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            header = root / 'mem.h'
            header.write_text('''static int align2(int x) {
    return (x + 1) & ~1;
}
#define GET8(p) ((unsigned char *)(p))[0]
''')
            code = root / 'control.c'
            code.write_text('''#include "mem.h"
int first(unsigned char *p) { return GET8(p) + align2(3); }
int second(unsigned char *p) { return GET8(p); }
int main(void) { unsigned char b = 5; return first(&b) != 9 || second(&b) != 5; }
''')
            binary, profile, merged = root / 'unit', root / 'raw.profraw', root / 'merged.profdata'
            subprocess.run([native._tool('clang'), '-O0', '-g', '-fcoverage-mapping',
                            '-fprofile-instr-generate', code, '-o', binary], check=True)
            subprocess.run([binary], env=dict(os.environ, LLVM_PROFILE_FILE=str(profile)), check=True)
            subprocess.run([native._tool('llvm-profdata'), 'merge', '-sparse', profile, '-o', merged], check=True)
            report = json.loads(subprocess.check_output(
                [native._tool('llvm-cov'), 'export', binary, f'-instr-profile={merged}']))['data'][0]
            file = {Path(f['filename']).name: f for f in report['files']}[header.name]
            self.assertEqual(file['summary']['lines']['count'], 3)
            ast = json.loads(subprocess.check_output(
                [native._tool('clang'), '-fsyntax-only', '-Xclang', '-ast-dump=json', code]))
            bodies = native._ast_sites(ast, header.read_bytes(), header.name)
            points = native._normalize_file(file, bodies, report, header.read_bytes())
            self.assertEqual({p[0]: p[-1] for p in points['lines']},
                             {1: 1, 2: 1, 3: 1, 4: 2})

    def test_normalize_merges_consumer_macro_lines(self):
        # Public normalize(): the designated owner TU supplies the inline
        # function; a consumer TU contributes only its outside-body macro
        # lines (disjoint GB merged in, GA hits summed across both TUs).
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            out = root / 'out'
            out.mkdir()
            (root / 'mem.h').write_text('''static int align2(int x) {
    return (x + 1) & ~1;
}
#define GA(p) ((unsigned char *)(p))[0]
#define GB(p) ((unsigned char *)(p))[1]
''')
            sources = {
                'owner': '''#include "mem.h"
int owner_fn(unsigned char *p) { return GA(p) + align2(3); }
int main(void) { unsigned char b[2] = {5, 7}; return owner_fn(b) != 9; }
''',
                'consumer': '''#include "mem.h"
int consumer_fn(unsigned char *p) { return GA(p) + GB(p); }
int main(void) { unsigned char b[2] = {5, 7}; return consumer_fn(b) != 12; }
''',
            }
            for stem, text in sources.items():
                code = root / f'{stem}.c'
                code.write_text(text)
                binary = root / f'{stem}_unit'
                profile = root / f'{stem}.profraw'
                merged = out / f'{stem}.profdata'
                flags = [f'-fcoverage-prefix-map={root}=/source']
                subprocess.run([native._tool('clang'), '-O0', '-g', '-fcoverage-mapping',
                                '-fprofile-instr-generate', *flags, code, '-o', binary], check=True)
                subprocess.run([binary], env=dict(os.environ, LLVM_PROFILE_FILE=str(profile)), check=True)
                subprocess.run([native._tool('llvm-profdata'), 'merge', '-sparse', profile, '-o', merged], check=True)
                (out / f'{stem}.llvm.json').write_bytes(subprocess.check_output(
                    [native._tool('llvm-cov'), 'export', binary, f'-instr-profile={merged}']))
                (out / f'{stem}.ast.json').write_bytes(subprocess.check_output(
                    [native._tool('clang'), '-fsyntax-only', '-Xclang', '-ast-dump=json', *flags, code]))
            saved = native.HEADER_TARGETS.get('mem.h')
            native.HEADER_TARGETS['mem.h'] = 'owner'
            try:
                records = native.normalize(root, out, ['mem.h', 'owner.c', 'consumer.c'], 'clang18')
            finally:
                if saved is None:
                    del native.HEADER_TARGETS['mem.h']
                else:
                    native.HEADER_TARGETS['mem.h'] = saved
            self.assertEqual(set(records), {'mem.h', 'owner.c', 'consumer.c'})
            self.assertEqual({p[0]: p[-1] for p in records['mem.h']['lines']},
                             {1: 1, 2: 1, 3: 1, 4: 2, 5: 1})
            self.assertEqual(len(records['mem.h']['functions']), 1)
            self.assertTrue(records['mem.h']['functions'][0][4].endswith('align2'))
            self.assertEqual(records['mem.h']['functions'][0][-1], 1)
