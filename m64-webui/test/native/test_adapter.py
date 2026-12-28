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
