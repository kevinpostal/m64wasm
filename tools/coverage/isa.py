"""Map LLVM and NASM listings to instruction and edge hits from Unicorn PCs."""

from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import tempfile


THUMB = 'armv7-thumb-neon-elf'
THUMB_MACHO = 'armv7-thumb-neon-macho'
THUMB_TARGETS = (THUMB, THUMB_MACHO)
ARM = {'armv7-neon-elf': ('armv7-linux-gnueabihf', 'elf32-littlearm'),
       'armv7-neon-macho': ('armv7-apple-ios9', 'mach-o arm'),
       THUMB_MACHO: ('armv7-apple-ios9', 'mach-o arm'),
       THUMB: ('armv7-linux-gnueabihf', 'elf32-littlearm')}
WINDOWS = {'win64-nasm': ('dyna_start_nasm_x64.S', 'dyna_start_nasm_x86.S'), 'win64-masm': ('dyna_start.S',)}
# File, target, ELF symbol and its dedicated section. The AMD64 System V
# byte array is selected by building the original translation unit as C++.
SWAPS = {
    'x86-fastcall-bytes': ('x86.c', 'i386-linux-gnu', 'co_swap_function', '.data.co_swap_function'),
    'amd64-sysv-bytes': ('amd64.c', 'x86_64-linux-gnu', '_ZL16co_swap_function', '.data._ZL16co_swap_function'),
    'amd64-sysv-inline': ('amd64.c', 'x86_64-linux-gnu', 'co_switch', '.text'),
}


def _llvm(name):
    return shutil.which(name + '-18') or name


def _inline_listing(source, flags, directory):
    # Clang emits no per-instruction DWARF for file-scope asm. Add line
    # directives in a second build and require identical machine instructions,
    # addresses and symbols to the unmodified C object before using its map.
    rows = source.read_text().splitlines(keepends=True)
    start, = [i for i, row in enumerate(rows) if row.strip() == 'asm(']
    end = next(i for i in range(start + 1, len(rows)) if rows[i].strip() == ');')
    rows[start] += '    ' + json.dumps(f'.file 1 "{source.name}"\n') + '\n'
    for i in range(start + 1, end):
        row = rows[i].strip()
        if row.startswith('DECL_ARMMODE('):
            continue
        line = json.loads(row).strip()
        if not line or line.startswith('#') or line.endswith(':'):
            continue
        if '\n' in line or ';' in line or line.startswith('.'):
            raise ValueError(f'Unsupported inline assembly on line {i + 1}')
        rows[i] = '    ' + json.dumps(f'.loc 1 {i + 1} 0\n') + '\n' + rows[i]
    annotated = directory / 'mapped.c'
    annotated.write_text(''.join(rows))
    obj = directory / 'mapped.o'
    subprocess.run([*flags, '-c', annotated, '-o', obj], check=True)
    return obj


def _disassembly_rows(dump):
    # Compare every disassembly row, including both halfwords of wide T32.
    return re.findall(r'^[ \t]*([0-9a-f]+):[ \t]+(.+)$', dump, re.M)


def _symbol_rows(symbols, variant):
    if variant == THUMB_MACHO:
        # Mach-O carries N_ARM_THUMB_DEF in n_desc, not in the address.
        rows = []
        for row in symbols.splitlines():
            match = re.fullmatch(r'([0-9a-f]+) \(__TEXT,__text\) external \[Thumb\] (\w+)', row)
            if not match:
                raise ValueError(f'Invalid Mach-O Thumb symbol: {row}')
            rows.append((match[2], 'T', match[1], '0'))
        return rows
    if variant != THUMB:
        return [row.split() for row in symbols.splitlines()]
    # llvm-nm strips the Thumb bit from STT_FUNC values. Require a single
    # Thumb code region, and validate the actual ELF interworking addresses
    # before turning them into even offsets for the disassembler and trace.
    rows = []
    mapping = []
    sections = set()
    for row in symbols.splitlines():
        if not re.match(r'^\s*[1-9]\d*:', row):
            continue
        _, value, size, kind, binding, _, section, name = row.split()
        if kind in ('FILE', 'SECTION'):
            continue
        addr = int(value, 16)
        sections.add(section)
        if name.startswith('$'):
            mapping.append((name.split('.')[0], addr))
        elif kind == 'FUNC' and binding == 'GLOBAL' and addr & 1:
            rows.append((name, 'T', f'{addr - 1:x}', size))
        else:
            raise ValueError(f'Invalid Thumb symbol: {row}')
    if mapping != [('$t', 0)] or len(sections) != 1:
        raise ValueError('Missing or mixed Thumb mapping symbols')
    return rows


def _swap_listing(source, variant):
    rows = source.read_text().splitlines()
    listing = []
    if variant == 'amd64-sysv-inline':
        start = rows.index('__asm__(') + 1
        for index in range(start, rows.index(');', start)):
            # ASM_PREFIX expands to the empty string for ELF.
            text = rows[index].removeprefix('ASM_PREFIX ').replace('" ASM_PREFIX "', '')
            asm = ' '.join(json.loads(text).split())
            if asm in ('.intel_syntax noprefix', '.globl co_switch', 'co_switch:', '.att_syntax'):
                continue
            asm = re.sub(r'0x0+([0-9a-f]+)', r'0x\1', asm)
            listing.append([index + 1, asm.replace(' ', '')])
        return listing

    # Each initializer row encodes one instruction. Check boundaries as
    # well as bytes against the real ELF data symbol, never the comments.
    start, = [i for i, row in enumerate(rows) if row == 'static unsigned char co_swap_function[] = {'
              and (variant == 'x86-fastcall-bytes' or rows[i - 1] == '#ifndef CO_USE_INLINE_ASM')]
    for index in range(start + 1, rows.index('};', start)):
        match = re.fullmatch(r'\s*((?:0x[0-9a-fA-F]{2},\s*)+)(?:/\*.*\*/)?\s*', rows[index])
        if not match:
            raise ValueError(f'Unsupported instruction bytes at {source}:{index + 1}')
        listing.append([index + 1, ''.join(re.findall(r'0x(..)', match[1])).lower()])
    return listing


def _assemble(root, path, variant, directory):
    source = root / path
    obj = directory / 'unit.o'
    listing = ''
    flags = []
    original = None
    thumb = variant in THUMB_TARGETS
    if variant == THUMB:
        symbol_tool = [_llvm('llvm-readelf'), '--symbols', '--wide']
    elif variant == THUMB_MACHO:
        symbol_tool = [_llvm('llvm-nm'), '-m', '--defined-only']
    else:
        symbol_tool = [_llvm('llvm-nm'), '-P', '--defined-only']
    if variant in ARM:
        target = ARM[variant][0]
        compiler = [_llvm('clang'), '--target=' + target, '-mthumb' if thumb else '-marm', '-mfpu=neon']
        subprocess.run([*compiler, '-g', '-c', path, '-o', obj], cwd=root, check=True)
        triple = target.replace('armv7', 'thumbv7') if thumb else target
        flags = ['--triple=' + triple, '--mattr=+neon']
        if source.suffix == '.c':
            annotated = _inline_listing(source, compiler, directory)
            listing = subprocess.check_output([_llvm('llvm-objdump'), '-drz', *flags, obj], text=True)
            # File-scope asm has a standalone line table, no DWARF compilation
            # unit for llvm-objdump -l to resolve.
            listing += subprocess.check_output([_llvm('llvm-dwarfdump'), '--debug-line', annotated], text=True)
            original = subprocess.check_output([*symbol_tool, obj], text=True)
            obj = annotated
    elif variant in SWAPS:
        name, target, _, section = SWAPS[variant]
        if source.name != name:
            raise ValueError(f'Wrong libco source for {variant}: {path}')
        language = ['-x', 'c++', '-std=gnu++98'] if variant == 'amd64-sysv-bytes' else []
        subprocess.run([_llvm('clang'), '--target=' + target, *language, '-ffunction-sections',
                        '-fdata-sections', '-I', source.parents[1] / 'include', '-c', source, '-o', obj], check=True)
        listing = _swap_listing(source, variant)
        flags = ['-D', '-j', section, '--x86-asm-syntax=intel', '--print-imm-hex']
    elif variant == 'win64-nasm':
        log = directory / 'unit.lst'
        subprocess.run(['nasm', '-f', 'win64', '-l', log, '-o', obj, path], cwd=root, check=True)
        listing = log.read_text()
    elif variant == 'win64-masm':
        # Mixed dialect: retain MASM source and line numbers, spelling only the
        # three NASM conditional directives as their MASM equivalents.
        asm = directory / 'unit.asm'
        asm.write_text(re.sub(r'^%(ifdef WIN64|else|endif)$', r'\1', source.read_text(), flags=re.M))
        result = subprocess.run([_llvm('llvm-ml'), '--m64', '/DWIN64=1', '--show-inst-operands',
                                 '/c', '/Fo' + str(obj), asm], stderr=subprocess.PIPE, text=True)
        if result.returncode:
            raise ValueError(result.stderr)
        listing = result.stderr
    else:
        raise ValueError(f'Unsupported ISA variant {variant}')
    dump = subprocess.check_output([_llvm('llvm-objdump'), '-hlrdz', *flags, obj], text=True)
    symbols = subprocess.check_output([*symbol_tool, obj], text=True)
    if original is not None and _symbol_rows(original, variant) != _symbol_rows(symbols, variant):
        raise ValueError(f'Changed inline assembly symbols in {path}')
    return {'path': path, 'variant': variant, 'sha256': sha256(source.read_bytes()).hexdigest(),
            'listing': listing, 'dump': dump, 'symbols': symbols}


def _arm_instruction(fields, thumb, row):
    # llvm-objdump prints a little-endian A32 word, but T32 is printed in
    # execution order as one or two individually little-endian halfwords.
    width = 2 if thumb else 4
    if not re.fullmatch('[0-9a-f]{%d}' % (2 * width), fields[0]):
        raise ValueError(f'Wrong ARM instruction encoding: {row}')
    word = int(fields.pop(0), 16)
    raw = word.to_bytes(width, 'little')
    if thumb and word >= 0xe800:  # prefixes 11101, 11110 and 11111
        if not fields or not re.fullmatch('[0-9a-f]{4}', fields[0]):
            raise ValueError(f'Missing Thumb halfword: {row}')
        raw += int(fields.pop(0), 16).to_bytes(2, 'little')
    if not fields:
        raise ValueError(f'Missing ARM opcode: {row}')
    # Only direct conditional branches have distinct observable successors
    # here. Reject IT blocks and unsupported conditional transfers.
    branch = re.fullmatch(r'b(eq|ne|hs|cs|lo|cc|mi|pl|vs|vc|hi|ls|ge|lt|gt|le)(?:\.w)?', fields[0])
    if thumb:
        conditional = 0xd000 <= word < 0xde00
        if fields[0].startswith(('it', 'cbz', 'cbnz')) or conditional != bool(branch):
            raise ValueError(f'Unsupported Thumb condition: {row}')
    else:
        conditional = word >> 28 < 14
        if conditional and not branch:
            raise ValueError(f'Unsupported predicated instruction: {row}')
    return raw, conditional


def _decode_swap(report):
    variant, dump, listing = report['variant'], report['dump'], report['listing']
    name, target, symbol, section = SWAPS[variant]
    inline = variant == 'amd64-sysv-inline'
    fmt = 'elf32-i386' if target.startswith('i386') else 'elf64-x86-64'
    if Path(report['path']).name != name or f'file format {fmt}\n' not in dump:
        raise ValueError(f'Wrong libco object for {variant}')
    kind = 'TEXT' if inline else 'DATA'
    sizes = re.findall(r'^ +\d+ +' + re.escape(section) + r' +([\da-f]+) +0+ +' + kind + '$', dump, re.M)
    if len(sizes) != 1 or re.findall(r'^0+ <(.+)>:$', dump, re.M) != [symbol]:
        raise ValueError(f'Unexpected libco section or entry for {variant}')
    size = int(sizes[0], 16)
    symbols = _symbol_rows(report['symbols'], variant)
    # The file-scope asm label has no ELF .size; -ffunction-sections
    # leaves the entire .text section to it, with C bodies elsewhere.
    expected = [symbol, 'T' if inline else 'd', '0', '0' if inline else f'{size:x}']
    if not size or [row for row in symbols if row[0] == symbol] != [expected]:
        raise ValueError(f'Missing or inconsistent libco symbol {symbol}')

    code = bytearray()
    lines, relocations = {}, {}
    expected_relocations = set()
    for addr, text in _disassembly_rows(dump):
        pc = int(addr, 16)
        fields = text.split()
        if fields[0] == 'R_X86_64_PC32':
            if (fields[1:] != ['.bss.co_active_handle-0x4'] or pc + 4 != len(code)
                    or code[pc:] != bytes(4) or pc in relocations):
                raise ValueError(f'Invalid co_active_handle relocation: {text}')
            relocations[pc] = 'co_active_handle'
            continue
        if pc != len(code) or len(lines) >= len(listing):
            raise ValueError(f'Unmapped libco instruction: {text}')
        line, source = listing[len(lines)]
        while fields and re.fullmatch('[0-9a-f]{2}', fields[0]):
            code.append(int(fields.pop(0), 16))
        if pc == len(code) or not fields or fields[0] not in ('mov', 'pop', 'jmp', 'ret'):
            raise ValueError(f'Unsupported libco instruction: {text}')
        if inline:
            # Compare the Intel operands too, not just the instruction
            # count. Relocated RIP displacements are zero in the object.
            instruction = ''.join(fields).partition('#')[0].replace('qwordptr', '')
            if source.replace('+co_active_handle', '') != instruction:
                raise ValueError(f'Inline instruction mismatch at {name}:{line}')
            if '+co_active_handle' in source:
                expected_relocations.add(len(code) - 4)
        elif code[pc:].hex() != source:
            raise ValueError(f'Instruction bytes mismatch at {name}:{line}')
        lines[pc] = line
    if len(code) != size or len(lines) != len(listing):
        raise ValueError(f'Incomplete libco instruction map for {variant}')
    if relocations.keys() != expected_relocations:
        raise ValueError('Missing or misplaced co_active_handle relocation')
    return bytes(code), relocations, lines, {}, {0: 'co_switch' if inline else 'co_swap_function'}


def _decode(report):
    """Rebuild the entire denominator before considering any execution trace."""
    variant, dump, listing = report['variant'], report['dump'], report['listing']
    if variant in SWAPS:
        return _decode_swap(report)
    arm = variant in ARM
    name = Path(report['path']).name
    fmt = ARM[variant][1] if arm else 'coff-x86-64'
    if not arm and name not in WINDOWS[variant]:
        raise ValueError(f'Wrong Windows assembler for {name}')
    if f'file format {fmt}\n' not in dump or dump.count('Disassembly of section ') != 1:
        raise ValueError(f'Unexpected object format or sections for {variant}')
    sections = re.findall(r'^ +\d+ +(\S+) +([\da-f]+) +[\da-f]+ +TEXT$', dump, re.M)
    sizes = [int(size, 16) for section, size in sections if section in ('.text', '__text')]
    if len(sizes) != 1 or not sizes[0] or sum(int(s, 16) for _, s in sections) != sizes[0]:
        raise ValueError(f'Unmapped or missing text in {name}')

    # ARM DWARF and NASM -l give address/line pairs. llvm-ml emits a source
    # location per parsed instruction; require one-to-one with disassembly.
    if arm:
        if name.endswith('.c'):
            if not listing or _disassembly_rows(listing) != _disassembly_rows(dump):
                raise ValueError(f'Inline debug mapping changed the instruction stream in {name}')
            if re.findall(r'^ +name: "([^"]+)"$', listing, re.M) != [name]:
                raise ValueError(f'Unexpected inline source table in {name}')
            locations = [(line, address) for address, line in re.findall(
                r'^0x([0-9a-f]+) +(\d+) +0 +1 +0 +0 +0 +is_stmt *$', listing, re.M)]
            ends = re.findall(r'^0x([0-9a-f]+) +\d+ +0 +1 +0 +0 +0 +is_stmt end_sequence *$', listing, re.M)
            row_count = len(re.findall(r'^0x', listing, re.M))
            if [int(address, 16) for address in ends] != sizes or row_count != len(locations) + 1:
                raise ValueError(f'Incomplete inline line table in {name}')
        else:
            locations = re.findall(r'^; (?:.*/)?' + re.escape(name) + r':(\d+)\n +([\da-f]+):', dump, re.M)
    elif variant == 'win64-nasm':
        locations = re.findall(r'^ *(\d+) +([\dA-Fa-f]{8}) +', listing, re.M)
    else:
        locations = [(line, None) for line in re.findall(r':(\d+):\d+: note: parsed instruction:', listing)]

    code = bytearray()
    lines, branches, relocations = {}, {}, {}
    for row in dump.splitlines():
        match = re.match(r'^\s*([\da-f]+):\s+(.+)$', row)
        if not match:
            continue
        addr = int(match[1], 16)
        fields = match[2].split()
        if fields[0] == 'IMAGE_REL_AMD64_REL32' and not arm:
            if addr in relocations or addr + 4 != len(code) or code[addr:] != bytes(4):
                raise ValueError(f'Unexpected relocation: {row}')
            relocations[addr] = fields[1]
            continue
        if addr != len(code) or len(lines) >= len(locations):
            raise ValueError(f'Unmapped instruction: {row}')
        line, offset = locations[len(lines)]
        if offset is not None and int(offset, 16) != addr:
            raise ValueError(f'Mismatched source address: {row}')
        lines[addr] = int(line)
        if arm:
            raw, conditional = _arm_instruction(fields, variant in THUMB_TARGETS, row)
            code.extend(raw)
        else:
            while fields and re.fullmatch('[0-9a-f]{2}', fields[0]):
                code.append(int(fields.pop(0), 16))
            conditional = fields[0].startswith(('j', 'loop')) and fields[0] not in ('jmp', 'jmpq')
            if not conditional and fields[0] not in ('pushq', 'popq', 'movq', 'leaq', 'subq', 'andq',
                                                       'callq', 'jmp', 'jmpq', 'retq'):
                raise ValueError(f'Unsupported x64 instruction: {row}')
        if fields[0] == '<unknown>' or fields[0].startswith('.'):
            raise ValueError(f'Undecoded instruction: {row}')
        if conditional:
            branches[addr] = (int(fields[1], 16), len(code))
    if len(code) != sizes[0] or len(locations) != len(lines):
        raise ValueError(f'Incomplete instruction map for {name}')
    for taken, fallthrough in branches.values():
        if taken == fallthrough or taken not in lines or fallthrough not in lines:
            raise ValueError(f'Unobservable branch in {name}')

    entries = {}
    symbols = _symbol_rows(report['symbols'], variant)
    for row in symbols:
        symbol, kind, offset, _ = row
        if not arm and kind == 't' and symbol in ('_A1', '_A2'):
            continue  # intra-procedure call/pop and return labels
        if kind in ('T', 't'):
            addr = int(offset, 16)
            # ARM exports both C symbol spellings at the same entry PC.
            key = symbol.removeprefix('_') if arm else symbol
            if entries.setdefault(addr, key) != key or addr not in lines:
                raise ValueError(f'Ambiguous function address: {row}')
    if 0 not in entries:
        raise ValueError(f'No function at start of {name}')
    if arm:
        exports = [symbol for symbol, kind, offset, _ in symbols if kind == 'T' and int(offset, 16) == 0]
        if sorted(exports) != ['_' + entries[0], entries[0]]:
            raise ValueError(f'Missing ARM entry alias in {name}')
    return bytes(code), relocations, lines, branches, entries


def collect(root: Path, out: Path, paths: list[str], variant: str):
    exercise = runpy.run_path(str(root / 'm64-webui/test/isa/units.py'))['exercise']
    reports = []
    for path in paths:
        with tempfile.TemporaryDirectory() as tmp:
            report = _assemble(root, path, variant, Path(tmp))
        code, relocations, _, _, entries = _decode(report)
        report['runs'] = exercise(entries[0], code, relocations, variant)
        reports.append(report)
    (out / 'isa.json').write_text(json.dumps(reports) + '\n')


def _points(report):
    _, _, lines, branches, entries = _decode(report)
    hits, edges = Counter(), Counter()
    for trace in report['runs']:
        if not trace or trace[0] != 0 or any(type(pc) is not int or pc not in lines for pc in trace):
            raise ValueError('Invalid instruction trace')
        hits.update(trace)
        for i, pc in enumerate(trace):
            if pc in branches:
                if i + 1 == len(trace) or trace[i + 1] not in branches[pc]:
                    raise ValueError('Missing or invalid branch successor')
                edges[pc, trace[i + 1]] += 1

    def point(pc, tag, count):
        return [lines[pc], 0, lines[pc], 0, f'{pc:#x}:{tag}', count]

    return {
        'lines': [point(pc, 'instruction', hits[pc]) for pc in lines],
        'functions': [point(pc, name, hits[pc]) for pc, name in entries.items()],
        'branches': [point(pc, label, edges[pc, target]) for pc, targets in branches.items()
                     for label, target in zip(('taken', 'fallthrough'), targets)],
        'na': {} if branches else {'branches': f'No conditional transfers in {len(lines)} decoded '
                                              f'{report["variant"]} instructions'},
    }


def normalize(root: Path, out: Path, paths: list[str], variant: str) -> dict:
    reports = json.loads((out / 'isa.json').read_bytes())
    if [report['path'] for report in reports] != paths:
        raise ValueError('Missing, duplicate or unexpected ISA source')
    result = {}
    for report in reports:
        path = report['path']
        if variant != report['variant'] or sha256((root / path).read_bytes()).hexdigest() != report['sha256']:
            raise ValueError(f'Wrong variant or stale listing: {path}')
        if variant in SWAPS and report['listing'] != _swap_listing(root / path, variant):
            raise ValueError(f'Wrong libco source map: {path}')
        result[path] = _points(report)
    return result
