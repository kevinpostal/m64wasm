"""One bit per source point per invocation, read back from the software GPU.

The admitted GLSL subset has no loops, calls to user functions, macros or
short-circuit expressions. Thus each site executes at most once per invocation.
Do not silently generalize these maps to shader variants that violate that rule.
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
  | (?:layout\([^()]+\)\s*)?(?:uniform|out|in)\s+\w+\s+\w+;
  | layout\(local_size_x_id\s*=\s*0\)\s+in;
  | layout\(constant_id\s*=\s*1\)\s+const\ int\ PAGE_STRIDE\s*=\s*\d+;
  | layout\([^()]+\)\s*(?:(?:readonly|writeonly)\s+)?(?:uniform|buffer)\s+\w+
''', re.X)
BUILTINS = {'vec2', 'vec4', 'ivec2', 'uvec4', 'uint', 'int', 'float', 'texture', 'textureLod', 'texelFetch'}


def require(ok, message):
    if not ok:
        raise ValueError(message)


class Shader:
    def __init__(self, source, stage, es):
        self.source = source
        self.invocations, self.index = STAGES[stage]
        self.es = es
        # Blank comments without moving byte columns. No preprocessing directive
        # other than a version or a fixed extension is accepted.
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
        while DECLARATION.fullmatch(self.peek()):
            if not self.take().endswith(';'):
                require(self.take() == '{', 'Missing interface block')
                while re.fullmatch(r'(?:float|uint|uvec4) \w+(?:\[\d*\])?;', self.peek()):
                    self.take()
                require(re.fullmatch(r'}(?: \w+)?;', self.take()), 'Unsupported interface member')
        header = '\n'.join(lines[:self.current()[0] - 1])
        if es:
            qualifier = 'flat' if stage == 'vert' else 'layout(location=1)'
            storage = f'{qualifier} out highp uint m64Probe;'
        else:
            binding = 4 if stage == 'frag' else 3
            storage = f'layout(set=0,binding={binding},std430) buffer M64Trace {{ uint m64Probe[]; }};'
        self.output = [header, storage]
        while self.pos < len(self.code):
            match = re.fullmatch(r'void\s+(\w+)\(\)', self.peek())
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
        require(bit < 2**32, 'Shader exceeds the 32-point trace word')
        self.points.append((metric, [line, col, line, col + len(text), label], bit))
        return bit

    def probe(self, bit):
        if self.es:
            self.output.append(f'm64Probe |= {bit}u;')
        else:
            self.output.append(f'atomicOr(m64Probe[{self.index}], {bit}u);')

    def block(self):
        body = []
        while self.peek() != '}':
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
        require(not re.search(r'\?|&&|\|\||\^\^|#|\b(?:for|while|do|switch|discard|break|continue)\b', text)
                and set(calls) <= BUILTINS, f'Unmapped expression at {line}:{col}: {text}')
        bit = self.site('statements', 'if' if conditional else 'statement')
        self.probe(bit)
        if conditional:
            yes = self.site('branches', 'true')
            no = self.site('branches', 'false')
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
        require(text == 'return;' or re.fullmatch(r'(?:\w+\s+)?\w+(?:\[[^;{}]+\])?\s*[+*]?=\s*[^;{}]+;', text),
                f'Unsupported shader statement at {line}:{col}: {text}')
        self.output.append(self.take())
        return bit, 'return' if text == 'return;' else None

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
                if action:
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


def cases(root, paths, variant):
    suites = runpy.run_path(str(root / TEST / 'cases.py'))['CASES']
    require(variant in suites and len(paths) == len(set(paths)), 'Unknown shader variant or duplicate source')
    for name, (expected, names) in suites[variant].items():
        if not set(names).issubset(paths):
            continue
        stages = ('comp',) if len(names) == 1 else ('vert', 'frag')
        shaders = {path: Shader((root / path).read_bytes(), stage, variant == 'gles300')
                   for path, stage in zip(names, stages, strict=True)}
        digest = sha256(f'{variant}/{name}'.encode())
        for path, shader in shaders.items():
            digest.update(path.encode())
            digest.update(sha256(shader.source).digest())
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
        for name, stages, expected, shaders, digest in cases(root, paths, variant):
            for mode in ('original', 'probed'):
                command = [runner, mode] if es else [runner, name, mode]
                for stage, shader in zip(stages, shaders.values(), strict=True):
                    src = tmp / f'{name}.{stage}'
                    src.write_bytes(shader.source if mode == 'original' else shader.probed)
                    if not es:
                        binary = src.with_suffix(f'.{stage}.spv')
                        subprocess.run(['glslangValidator', '-V', '-o', binary, src], check=True)
                        src = binary
                    command.append(src)
                readback = subprocess.check_output(command, env=env, cwd=tmp, timeout=30)
                (out / f'{name}.{mode}.bin').write_bytes(digest + readback)
                require(readback.startswith(expected), f'{name}: wrong {mode} GPU output: {readback[:len(expected)].hex()}')


def normalize(root: Path, out: Path, paths: list[str], variant: str) -> dict:
    result = {path: {'unmeasured': f'No complete shader unit pipeline for {variant}: {path}'} for path in paths}
    files = set()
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
        require(len(data) == offset + 4 * sum(s.invocations for s in shaders.values()),
                f'{name}: wrong shader probe count')
        for path, shader in shaders.items():
            words = struct.unpack_from(f'<{shader.invocations}I', data, offset)
            result[path] = shader.metrics(words)
            offset += 4 * shader.invocations
    require(set(out.glob('*.bin')) == files, 'Unexpected shader readback')
    return result
