"""Read back GPU probes for a restricted GLSL subset without loops or short circuits.

Single-visit programs use one bit per site. The divot filter calls helpers
repeatedly and instead records validated per-site counts for each fragment.
"""

from collections import defaultdict
from hashlib import sha256
import os
from pathlib import Path
import re
import runpy
import struct
import subprocess
import tempfile


TEST = Path('m64-webui/test/shader')
STAGES = {'vert': (3, 'gl_VertexIndex'), 'frag': (4, 'uint(gl_FragCoord.y) * 2u + uint(gl_FragCoord.x)'),
          'comp': (20, 'gl_GlobalInvocationID.x')}

# Only interfaces and compile-time constants may precede the functions.
DECLARATION = re.compile(r'''
    precision\ highp\ float;
  | (?:layout\([^()]+\)\s*)?(?:uniform|out|in)\s+(?:mediump\s+)?\w+\s+\w+;
  | layout\(local_size_x_id\s*=\s*0\)\s+in;
  | layout\(constant_id\s*=\s*1\)\s+const\ int\ PAGE_STRIDE\s*=\s*\d+;
  | layout\([^()]+\)\s*(?:(?:readonly|writeonly)\s+)?(?:uniform|buffer)\s+\w+
''', re.X)
BUILTINS = {'vec2', 'vec4', 'ivec2', 'uvec4', 'uint', 'int', 'float', 'texture', 'textureLod', 'texelFetch',
            'any', 'greaterThanEqual', 'imageStore', 'ivec3', 'texelFetchOffset'}

# Only this reviewed pair of flat headers is admitted. Their contents are
# compiled into both versions; neither header receives execution credit here.
VRAM_HEADERS = {
    'small_types.h': 'd6ede51ef9b5c076fe4c8b94edd9dfe8e299e850663c21702df7642185ace6f1',
    'vi_status.h': 'e7c2be5bb2849b5e648f0e350d9c749f628744a3c560407e851a8901c81196e4',
}
VRAM_DECLARATION = re.compile(r'''
    \#include\ "(?:vi_status|small_types)\.h"
  | layout\(local_size_x\ =\ 16,\ local_size_y\ =\ 8\)\ in;
  | layout\([^()]+\)\ uniform\ writeonly\ uimage2D\ \w+;
  | (?:layout\(constant_id\ =\ \d+\)\ )?const\ int\ \w+\ =\ [\w <>-]+;
''', re.X)


def require(ok, message):
    if not ok:
        raise ValueError(message)


class Shader:
    counted = False

    def __init__(self, source, stage, es, vram_dir=None):
        self.source = self.original = source
        self.invocations, self.index = STAGES[stage]
        self.es = es
        self.vram = vram_dir is not None
        self.called = False
        if self.vram:
            require(stage == 'comp' and not es, 'Invalid VRAM stage')
            self.invocations = 16 * 8
            self.index = 'gl_GlobalInvocationID.y * 16u + gl_GlobalInvocationID.x'
            self.format_tests = {}
        # A pair of uint32 atomics for the longer VRAM trace; no int64 GPU support needed.
        self.trace = struct.Struct(f'<{self.invocations}{"Q" if self.vram else "I"}')
        # Blank comments without moving byte columns. Parse the including source
        # before expanding headers so the reported spans are original positions.
        text = re.sub(rb'/\*.*?\*/|//[^\n]*', lambda m: re.sub(rb'[^\n]', b' ', m[0]), source, flags=re.S)
        lines = text.decode('ascii').splitlines()
        require(b'\\' not in source and 'm64Probe' not in text.decode('ascii'), 'Ambiguous shader mapping')
        self.code = [(i, len(line) - len(line.lstrip()), line.strip())
                     for i, line in enumerate(lines, 1) if line.strip()]
        self.pos = 0
        self.points = []
        self.functions = {}
        version = '#version 300 es' if es else '#version 450'
        require(self.take() == version, f'Expected {version}')
        if self.peek() == '#extension GL_EXT_samplerless_texture_functions : require':
            self.take()
        while DECLARATION.fullmatch(self.peek()) or (self.vram and VRAM_DECLARATION.fullmatch(self.peek())):
            declaration = self.take()
            if not declaration.endswith(';') and not declaration.startswith('#include'):
                require(self.take() == '{', 'Missing interface block')
                while re.fullmatch(r'(?:float|uint|uvec4|int|ivec2|mem_u8|mem_u16) \w+(?:\[\d*\])?;', self.peek()):
                    self.take()
                require(re.fullmatch(r'}(?: \w+)?;', self.take()), 'Unsupported interface member')
        header = '\n'.join(lines[:self.current()[0] - 1])
        if self.vram:
            require('layout(local_size_x = 16, local_size_y = 8) in;' in header, 'Unknown workgroup dimensions')
            body_tokens = set(re.findall(r'\w+', '\n'.join(lines[self.current()[0] - 1:])))
            for filename, digest in VRAM_HEADERS.items():
                contents = (vram_dir / filename).read_bytes()
                require(sha256(contents).hexdigest() == digest, f'Unreviewed GLSL include: {filename}')
                directive = f'#include "{filename}"'
                require(header.count(directive) == source.count(directive.encode()) == 1,
                        f'Expected one top-level include: {filename}')
                definitions = set(re.findall(r'^#define\s+(\w+)', contents.decode('ascii'), re.M))
                require(not body_tokens & definitions, 'Unmapped GLSL macro in executable code')
                header = header.replace(directive, contents.decode('ascii'))
                self.original = self.original.replace(directive.encode(), contents)
        if es:
            qualifier = 'flat' if stage == 'vert' else 'layout(location=1)'
            storage = f'{qualifier} out highp uint m64Probe;'
        else:
            binding = 4 if stage == 'frag' else 3
            storage = f'layout(set=0,binding={binding},std430) buffer M64Trace {{ uint m64Probe[]; }};'
        self.output = [header, storage]
        while self.pos < len(self.code):
            match = re.fullmatch(r'void\s+(\w+)\(\)', self.peek())
            if self.vram and not match:
                match = re.fullmatch(r'uvec4 (fetch_color)\(ivec2 \w+\)', self.peek())
            if self.counted and not match:
                match = (re.fullmatch(r'void (swap)\(inout uint a, inout uint b\)', self.peek()) or
                         re.fullmatch(r'uint (median3)\(uint left, uint center, uint right\)', self.peek()))
            require(match and match[1] not in self.functions and match[1] not in BUILTINS,
                    f'Unsupported shader function: {self.current()}')
            name = match[1]
            bit = self.site('functions', name)
            self.output.append(self.take())
            require(self.take() == '{', 'Expected shader function body')
            self.output.append('{')
            if name == 'main' and es:
                self.output.append('m64Probe = 0u;')
            self.probe(bit)
            self.functions[name] = (bit, self.block())
            self.output.append('}')
        require('main' in self.functions, 'Missing shader entry point')
        require(not self.vram or self.called, 'Expected one VRAM fetch call site')
        self.probed = '\n'.join(self.output).encode('ascii')

    def current(self):
        require(self.pos < len(self.code), 'Incomplete shader')
        return self.code[self.pos]

    def peek(self):
        return self.current()[2]

    def take(self):
        text = self.peek()
        self.pos += 1
        return text

    def site(self, metric, label):
        line, col, text = self.current()
        bit = 1 << len(self.points)
        require(bit < 1 << (64 if self.vram or self.counted else 32), 'Shader exceeds the trace word')
        self.points.append((metric, [line, col, line, col + len(text), label], bit))
        return bit

    def probe(self, bit):
        if self.es:
            self.output.append(f'm64Probe |= {bit}u;')
        else:
            index = self.index
            if self.vram:
                high = int(bit >= 2**32)
                index = f'2u * ({index}) + {high}u'
                bit >>= 32 * high
            self.output.append(f'atomicOr(m64Probe[{index}], {bit}u);')

    def block(self):
        body = []
        while self.peek() != '}':
            if re.fullmatch(r'uvec4 \w+;', self.peek()):  # No initializer or executable operation.
                self.output.append(self.take())
            else:
                body.append(self.statement())
        self.take()
        return body

    def arm(self, bit, present=True):
        self.output.append('{')
        self.probe(bit)
        body = []
        if present:
            if self.peek() == '{':
                self.take()
                body = self.block()
            else:
                body = [self.statement()]
        self.output.append('}')
        return bit, body

    def statement(self):
        line, col, text = self.current()
        conditional = re.fullmatch(r'if\s*\(([^;{}]+)\)', text)
        expression = conditional[1] if conditional else text
        calls = re.findall(r'\b(\w+)\s*\(', expression)
        callee = None
        if self.vram and re.fullmatch(r'uvec4 \w+\s*=\s*fetch_color\(\w+\);', text):
            require(not self.called and 'fetch_color' in self.functions, 'Repeated or recursive shader call')
            self.called = True
            callee = 'fetch_color'
        elif self.counted and re.fullmatch(r'swap\(\w+, \w+\);', text):
            callee = 'swap'
        elif self.counted and re.fullmatch(r'uint \w+ = median3\([\w., ]+\);', text):
            callee = 'median3'
        if callee:
            require(callee in self.functions, 'Forward or recursive shader call')
            calls.remove(callee)
        require(not re.search(r'\?|&&|\|\||\^\^|#|\b(?:for|while|do|switch|discard|break|continue)\b', text)
                and set(calls) <= BUILTINS, f'Unmapped expression at {line}:{col}: {text}')
        bit = self.site('statements', 'if' if conditional else 'statement')
        self.probe(bit)
        if conditional:
            yes = self.site('branches', 'true')
            no = self.site('branches', 'false')
            if self.vram and conditional[1] in ('FMT_RGBA8888', 'FMT_RGBA5551', '!FETCH_AA'):
                require(conditional[1] not in self.format_tests, 'Ambiguous VI format branch')
                self.format_tests[conditional[1]] = yes, no
            self.output.append(self.take())
            then = self.arm(yes)
            self.output.append('else')
            other = self.peek()
            if other == 'else':
                self.take()
            elif other.startswith('else if'):
                # The nested test starts after "else ", not on the outer if.
                row, start, _ = self.current()
                self.code[self.pos] = row, start + 5, other[5:]
            otherwise = self.arm(no, other == 'else' or other.startswith('else if'))
            return bit, (then, otherwise)
        returning = re.fullmatch(r'return(?: \w+)?;', text)
        require(returning or callee or re.fullmatch(r'(?:\w+\s+)?\w+(?:\.\w+|\[[^;{}]+\])?\s*(?:[+*&]|>>)?=\s*[^;{}]+;', text)
                or re.fullmatch(r'imageStore\([^;{}]+\);', text), f'Unsupported shader statement at {line}:{col}: {text}')
        self.output.append(self.take())
        return bit, 'return' if returning else callee

    def validate_scanout(self, name, expected, words):
        # A trace may be structurally valid but belong to another specialization.
        # Validate actual branch bits before merging dispatches. The second
        # format test is skipped altogether on the 8888 path.
        rgba32 = name in ('extract-8888', 'extract-scaled')
        outcomes = {'FMT_RGBA8888': rgba32, 'FMT_RGBA5551': None if rgba32 else name == 'extract-5551',
                    '!FETCH_AA': name == 'extract-scaled'}
        require(self.format_tests.keys() == outcomes.keys(), 'Unmapped VI format tests')
        mask = taken = 0
        for condition, outcome in outcomes.items():
            yes, no = self.format_tests[condition]
            mask |= yes | no
            if outcome is not None:
                taken |= yes if outcome else no
        entry = self.functions['fetch_color'][0]
        for lane, word in enumerate(words):
            written = expected[4 * lane + 3] != 0xa5
            require(bool(word & entry) == written, f'{name}: fetch/readback mismatch in lane {lane}')
            require(word & mask == (taken if written else 0), f'{name}: wrong VI specialization in lane {lane}')

    def validate_trace(self, word):
        # Reject missing outcomes, impossible paths, hits after a return, orphan
        # bits and hits in functions the admitted program cannot call.
        def walk(body):
            nonlocal remaining
            for bit, action in body:
                require(remaining & bit, 'Missing shader statement probe')
                remaining ^= bit
                if action == 'return':
                    return True
                if action == 'fetch_color':
                    entry, callee = self.functions[action]
                    require(remaining & entry, 'Missing shader callee entry')
                    remaining ^= entry
                    require(walk(callee), 'Missing shader callee return')
                elif action:
                    arms = [arm for arm in action if remaining & arm[0]]
                    require(len(arms) == 1, 'Missing or contradictory shader branch probes')
                    choice, child = arms[0]
                    remaining ^= choice
                    if walk(child):
                        return True
            return False

        entry, main = self.functions['main']
        require(word & entry, 'Missing shader entry probe')
        remaining = word ^ entry
        walk(main)
        require(not remaining, 'Unexpected shader probe bits')

    def metrics(self, words):
        for word in words:
            self.validate_trace(word)
        result = {'lines': [], 'statements': [], 'branches': [], 'functions': [], 'na': {}}
        lines = defaultdict(int)
        for metric, span, bit in self.points:
            result[metric].append(span + [sum(bool(word & bit) for word in words)])
            lines[span[0]] |= bit
        for line, mask in lines.items():
            result['lines'].append([line, 0, line, 0, 'glsl', sum(bool(word & mask) for word in words)])
        if not result['branches']:
            result['na']['branches'] = 'No conditional tests in parsed GLSL; ternaries, loops and short circuits rejected'
        if not result['statements']:
            result['na']['statements'] = 'All parsed GLSL function bodies are empty'
        return result


class DivotFilter(Shader):
    counted = True

    def __init__(self, path, dual):
        source = path.read_bytes()
        header = path.with_name('vi_debug.h').read_bytes()
        require(sha256(header).hexdigest() == '03e9acde344bb660230411f3024bc24894e4645f5902133884a6b43142b6c86b',
                'Unreviewed VI debug header')
        # DEBUG_ENABLE is off: this header defines only unused no-op macros.
        include = b'#include "vi_debug.h"'
        require(source.count(include) == 1 and b'GENERIC_MESSAGE' not in source, 'Unmapped VI debug code')
        # Map both FETCH_BUG sections without changing source line numbers.
        lines = source.replace(include, b'').splitlines(keepends=True)
        guarded = False
        guards = 0
        for i, line in enumerate(lines):
            if line.strip() == b'#if defined(FETCH_BUG) && FETCH_BUG':
                require(not guarded, 'Nested divot guard')
                guarded = True
                guards += 1
            elif guarded and line.strip() == b'#endif':
                guarded = False
            elif not guarded:
                continue
            else:
                require(not line.lstrip().startswith(b'#'), 'Unknown divot directive')
                if dual:
                    continue
            lines[i] = b'\n'
        require(not guarded and guards == 2, 'Incomplete divot guard mapping')
        super().__init__(b''.join(lines), 'frag', False)
        self.source = source
        self.original = source.replace(include, header)
        if dual:
            self.original = self.original.replace(b'#version 450', b'#version 450\n#define FETCH_BUG 1', 1)
        self.trace = struct.Struct('<256I')  # four pixels, 64 counters each

    def probe(self, bit):
        self.output.append(f'atomicAdd(m64Probe[64u * ({self.index}) + {bit.bit_length() - 1}u], 1u);')

    def metrics(self, words):
        require(len(words) == 256, 'Missing divot fragments')
        totals = defaultdict(int)
        for start in range(0, len(words), 64):
            counts = {1 << i: n for i, n in enumerate(words[start:start + 64])}
            calls = defaultdict(int, main=1)

            def walk(body, count):
                for index, (bit, action) in enumerate(body):
                    require(counts[bit] == count, 'Inconsistent divot statement count')
                    if action == 'return':
                        require(index == len(body) - 1, 'Unsupported nonterminal divot return')
                    elif isinstance(action, str):
                        calls[action] += count
                    elif action:
                        require(sum(counts[b] for b, _ in action) == count, 'Missing divot branch outcome')
                        for edge, child in action:
                            walk(child, counts[edge])

            # Calls only reach earlier declarations; validate repeated helper
            # entries against actual call-site counts, not a set of hit bits.
            for name, (entry, body) in reversed(self.functions.items()):
                require(counts[entry] == calls[name], 'Inconsistent divot call count')
                walk(body, calls[name])
            require(not any(words[start + len(self.points):start + 64]), 'Unknown divot counters')
            for bit, value in counts.items():
                totals[bit] += value
        result = {'lines': [], 'statements': [], 'branches': [], 'functions': [], 'na': {}}
        lines = defaultdict(int)
        for metric, span, bit in self.points:
            result[metric].append(span + [totals[bit]])
            if metric != 'branches':
                lines[span[0]] = totals[bit]
        result['lines'] = [[line, 0, line, 0, 'glsl', hits] for line, hits in lines.items()]
        return result


def cases(root, paths, variant):
    suites = runpy.run_path(str(root / TEST / 'cases.py'))['CASES']
    require(variant in suites and len(paths) == len(set(paths)), 'Unknown shader variant or duplicate source')
    # Specialization constants vary at dispatch, not at source mapping time.
    mapped = {}
    for name, (expected, names) in suites[variant].items():
        if not set(names).issubset(paths):
            continue
        stages = ('comp',) if len(names) == 1 else ('vert', 'frag')
        shaders = {}
        for path, stage in zip(names, stages, strict=True):
            if path not in mapped:
                src = root / path
                if src.name == 'vi_divot.frag':
                    mapped[path] = DivotFilter(src, variant == 'vulkan-vi-fetch-bug')
                else:
                    mapped[path] = Shader(src.read_bytes(), stage, variant == 'gles300',
                                          src.parent if src.name == 'extract_vram.comp' else None)
            shaders[path] = mapped[path]
        digest = sha256(f'{variant}/{name}'.encode())
        for path, shader in shaders.items():
            digest.update(path.encode())
            digest.update(sha256(shader.source).digest())
            if shader.vram or shader.counted:
                digest.update(sha256(shader.original).digest())
            digest.update(sha256(shader.probed).digest())
        yield name, stages, expected, shaders, digest.digest()


def collect(root: Path, out: Path, paths: list[str], variant: str):
    es = variant == 'gles300'
    env = dict(os.environ, MESA_SHADER_CACHE_DISABLE='true')
    if es:
        env.update(EGL_PLATFORM='surfaceless', LIBGL_ALWAYS_SOFTWARE='1', GALLIUM_DRIVER='llvmpipe')
        sources = ['gles.c', '-lEGL', '-lGLESv2']
    else:
        drivers = list(Path('/usr/share/vulkan/icd.d').glob('lvp_icd*.json'))
        require(len(drivers) == 1, 'Expected one lavapipe ICD')
        env.update(VK_DRIVER_FILES=str(drivers[0]))
        sources = ['vulkan.c', 'graphics.c', 'compute.c', '-lvulkan']
    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory)
        runner = tmp / 'unit'
        subprocess.run(['cc', '-std=c11', '-Wall', '-Wextra', '-Werror', '-o', runner, *sources],
                       cwd=root / TEST, check=True)
        compiled = {}
        for name, stages, expected, shaders, digest in cases(root, paths, variant):
            for mode in ('original', 'probed'):
                command = [runner, mode] if es else [runner, name, mode]
                for stage, shader in zip(stages, shaders.values(), strict=True):
                    key = shader, mode
                    if key not in compiled:
                        src = tmp / f'{name}.{mode}.{stage}'
                        src.write_bytes(shader.original if mode == 'original' else shader.probed)
                        if not es:
                            binary = src.with_suffix(f'.{stage}.spv')
                            target = ['--target-env', 'vulkan1.2'] if shader.vram else []
                            subprocess.run(['glslangValidator', '-V', *target, '-o', binary, src], check=True)
                            src = binary
                        compiled[key] = src
                    command.append(compiled[key])
                readback = subprocess.check_output(command, env=env, cwd=tmp, timeout=30)
                (out / f'{name}.{mode}.bin').write_bytes(digest + readback)
                require(readback.startswith(expected), f'{name}: wrong {mode} GPU output: {readback[:len(expected)].hex()}')


def normalize(root: Path, out: Path, paths: list[str], variant: str) -> dict:
    result = {path: {'unmeasured': f'No complete shader unit pipeline for {variant}: {path}'} for path in paths}
    files = set()
    traces = defaultdict(list)
    for name, _, expected, shaders, digest in cases(root, paths, variant):
        original = out / f'{name}.original.bin'
        probed = out / f'{name}.probed.bin'
        files.update((original, probed))
        require(original.is_file() and probed.is_file(), f'{name}: missing shader readback')
        reference = original.read_bytes()
        data = probed.read_bytes()
        require(reference == digest + expected and data.startswith(reference),
                f'{name}: stale shader map or incorrect GPU output')
        offset = len(reference)
        require(len(data) == offset + sum(s.trace.size for s in shaders.values()),
                f'{name}: wrong shader probe count')
        for path, shader in shaders.items():
            words = shader.trace.unpack_from(data, offset)
            if shader.vram:
                shader.validate_scanout(name, expected, words)
            traces[path, shader].extend(words)
            offset += shader.trace.size
    require(set(out.glob('*.bin')) == files, 'Unexpected shader readback')
    for (path, shader), words in traces.items():
        result[path] = shader.metrics(words)
    return result
