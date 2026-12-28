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


ARM = {'armv7-neon-elf': ('armv7-linux-gnueabihf', 'elf32-littlearm'),
       'armv7-neon-macho': ('armv7-apple-ios9', 'mach-o arm')}
WINDOWS = {'win64-nasm': 'dyna_start_nasm_x64.S', 'win64-masm': 'dyna_start.S'}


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


def _arm_words(dump):
    return re.findall(r'^\s*([0-9a-f]+):\s+([0-9a-f]{8})\s', dump, re.M)


def _assemble(root, path, variant, directory):
    source = root / path
    obj = directory / 'unit.o'
    listing = ''
    flags = []
    if variant in ARM:
        compiler = [_llvm('clang'), '--target=' + ARM[variant][0], '-marm', '-mfpu=neon']
        subprocess.run([*compiler, '-g', '-c', path, '-o', obj], cwd=root, check=True)
        flags = ['--triple=' + ARM[variant][0], '--mattr=+neon']
        if source.suffix == '.c':
            annotated = _inline_listing(source, compiler, directory)
            listing = subprocess.check_output([_llvm('llvm-objdump'), '-drz', *flags, obj], text=True)
            # File-scope asm has a standalone line table, no DWARF compilation
            # unit for llvm-objdump -l to resolve.
            listing += subprocess.check_output([_llvm('llvm-dwarfdump'), '--debug-line', annotated], text=True)
            for image in (obj, annotated):
                names = subprocess.check_output([_llvm('llvm-nm'), '-P', '--defined-only', image], text=True)
                if image == obj:
                    original = names
                elif names != original:
                    raise ValueError(f'Changed inline assembly symbols in {path}')
            obj = annotated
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
    symbols = subprocess.check_output([_llvm('llvm-nm'), '-P', '--defined-only', obj], text=True)
    return {'path': path, 'variant': variant, 'sha256': sha256(source.read_bytes()).hexdigest(),
            'listing': listing, 'dump': dump, 'symbols': symbols}


def _decode(report):
    """Rebuild the entire denominator before considering any execution trace."""
    variant, dump, listing = report['variant'], report['dump'], report['listing']
    arm = variant in ARM
    name = Path(report['path']).name
    fmt = ARM[variant][1] if arm else 'coff-x86-64'
    if not arm and WINDOWS[variant] != name:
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
            if not listing or _arm_words(listing) != _arm_words(dump):
                raise ValueError(f'Inline debug mapping changed the instruction stream in {name}')
            if re.findall(r'^ +name: "([^"]+)"$', listing, re.M) != [name]:
                raise ValueError(f'Unexpected inline source table in {name}')
            locations = [(line, address) for address, line in re.findall(
                r'^0x([0-9a-f]+) +(\d+) +0 +1 +0 +0 +0 +is_stmt *$', listing, re.M)]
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
            word = int(fields.pop(0), 16)
            code.extend(word.to_bytes(4, 'little'))
            # A32 condition field: 0..13 are predicated; only direct branches
            # have a distinct observable successor in this instrumentation.
            conditional = word >> 28 < 14
            if conditional and not re.fullmatch(r'b(eq|ne|hs|cs|lo|cc|mi|pl|vs|vc|hi|ls|ge|lt|gt|le)', fields[0]):
                raise ValueError(f'Unsupported predicated instruction: {row}')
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
    for row in report['symbols'].splitlines():
        symbol, kind, offset, _ = row.split()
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
        result[path] = _points(report)
    return result
