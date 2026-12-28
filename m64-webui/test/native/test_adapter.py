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
            code = root / 'register.c'
            code.write_text('''#include "address.h"
int read_reg(unsigned address, int enabled) {
    if (enabled) return OFFSET(address);
    return -1;
}
int write_reg(unsigned address) { return OFFSET(address); }
int main(void) { return read_reg(0x10c, 1) != 3; }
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
            self.assertEqual(files['register.c']['branches'][0][4:6], [1, 0])
            args = (header.read_bytes(), code.read_bytes(), files['address.h'], report)
            points = native._address_macros(*args)['lines']
            self.assertEqual({p[4].split(':')[0]: p[-1] for p in points}, {'read_reg': 1, 'write_reg': 0})
            report['functions'] = [f for f in report['functions'] if f['name'] != 'write_reg']
            with self.assertRaisesRegex(ValueError, 'Missing'):
                native._address_macros(*args)
