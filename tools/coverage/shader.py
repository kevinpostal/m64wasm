"""Read back GPU probes for a restricted GLSL subset without short circuits.

Single-visit programs use one bit per site. The VI filters and upscaling
passes use per-invocation counters for repeated calls and bounded loops.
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

# Only reviewed flat headers are admitted. Their contents are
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


FETCH_BUILTINS = BUILTINS | {'min', 'max', 'mix', 'equal', 'clamp', 'uvec3'}
VI_DEBUG = {'vi_debug.h': '03e9acde344bb660230411f3024bc24894e4645f5902133884a6b43142b6c86b'}
SCALE_BUILTINS = BUILTINS | {'vec3', 'uvec3', 'min', 'noise_get_full_gamma_dither', 'noise_get_partial_gamma_dither'}
UPSCALE_BUILTINS = BUILTINS | {'uint8_t', 'uint16_t'}
UPSCALE_DECLARATION = re.compile(r'''
    \#include\ "(?:small_types|fb_formats)\.h"
  | layout\(local_size_x_id\ =\ 3\)\ in;
  | layout\(constant_id\ =\ [0124]\)\ const\ (?:int|bool)\ \w+\ =\ (?:false|\d+(?:\ \*\ \d+)*);
  | const\ int\ RDRAM_MASK_\d+\ =\ RDRAM_(?:SIZE\ -\ 1|MASK_8\ >>\ [12]);
''', re.X)


def require(ok, message):
    if not ok:
        raise ValueError(message)


class Shader:
    builtins = BUILTINS
    counted = False
    fetch = False
    upscale = False
    scale = False
    fetch_const_seen = False

    def __init__(self, source, stage, es, include_dir=None, original=None):
        self.source = self.original = source if original is None else original
        self.invocations, self.index = STAGES[stage]
        self.es = es
        self.vram = include_dir is not None and not (self.upscale or self.counted)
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
        while (DECLARATION.fullmatch(self.peek()) or (self.vram and VRAM_DECLARATION.fullmatch(self.peek()))
               or (self.counted and self.peek() == '#include "vi_debug.h"')
               or (self.scale and self.peek() in ('#include "small_types.h"', '#include "vi_status.h"',
                                                  '#include "vi_debug.h"', '#include "noise.h"'))
               or (self.fetch and self.peek() in ('ivec2 pix;', '#include "small_types.h"', '#include "vi_status.h"'))
               or (self.upscale and UPSCALE_DECLARATION.fullmatch(self.peek()))):
            declaration = self.take()
            if not declaration.endswith(';') and not declaration.startswith('#include'):
                require(self.take() == '{', 'Missing interface block')
                while (re.fullmatch(r'(?:float|uint|uvec4|int|ivec2|mem_u8|mem_u16) \w+(?:\[\d*\])?;', self.peek())
                       or (self.upscale and self.peek() in ('uint8_t elems[];', 'uint16_t elems[];',
                                                            'uint num_pixels, fb_addr, fb_depth_addr;'))):
                    self.take()
                require(re.fullmatch(r'}(?: \w+)?;', self.take()), 'Unsupported interface member')
        header = '\n'.join(lines[:self.current()[0] - 1])
        if self.vram:
            require('layout(local_size_x = 16, local_size_y = 8) in;' in header, 'Unknown workgroup dimensions')
        if include_dir is not None:
            headers = VRAM_HEADERS if self.vram else self.headers
            require(header.count('#include') == len(headers), 'Unexpected shader include')
            body_tokens = set(re.findall(r'\w+', '\n'.join(lines[self.current()[0] - 1:])))
            for filename, digest in headers.items():
                contents = (include_dir / filename).read_bytes()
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
            binding = 5 if self.upscale else 4 if stage == 'frag' else 3
            storage = f'layout(set=0,binding={binding},std430) buffer M64Trace {{ uint m64Probe[]; }};'
        self.output = [header, storage]
        while self.pos < len(self.code):
            match = re.fullmatch(r'void\s+(\w+)\(\)', self.peek())
            if self.vram and not match:
                match = re.fullmatch(r'uvec4 (fetch_color)\(ivec2 \w+\)', self.peek())
            if self.upscale and not match:
                match = re.fullmatch(r'void ((?:copy|update)_rdram_(?:8|16|32))\(uint index\)', self.peek())
            if self.scale and not match:
                match = (re.fullmatch(r'uvec3 (vi_lerp)\(uvec3 a, uvec3 b, uint l\)', self.peek()) or
                         re.fullmatch(r'uvec3 (integer_gamma)\(uvec3 color\)', self.peek()))
            if self.fetch and not match:
                match = (re.fullmatch(r'uvec4 (fetch_color_offset)\(ivec2 offset\)', self.peek()) or
                         re.fullmatch(r'void (check_neighbor)\(uvec4 candidate,', self.peek()))
            elif self.counted and not match:
                match = (re.fullmatch(r'void (swap)\(inout uint a, inout uint b\)', self.peek()) or
                         re.fullmatch(r'uint (median3)\(uint left, uint center, uint right\)', self.peek()))
            if self.scale and self.peek() == 'layout(constant_id = 2) const bool FETCH_BUG = false;':
                require(not self.fetch_const_seen, 'Duplicate VI scale FETCH_BUG specialization')
                self.fetch_const_seen = True
                self.output.append(self.take())
                continue
            require(match and match[1] not in self.functions and match[1] not in self.builtins,
                    f'Unsupported shader function: {self.current()}')
            name = match[1]
            bit = self.site('functions', name)
            self.output.append(self.take())
            if self.fetch and name == 'check_neighbor':
                for args in ('inout uvec3 lo, inout uvec3 hi,', 'inout uvec3 second_lo, inout uvec3 second_hi)'):
                    require(self.take() == args, 'Unmapped VI neighbor signature')
                    self.output.append(args)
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

    def site(self, metric, label, part=None):
        line, col, text = self.current()
        if part is not None:
            col += text.index(part)
            text = part
        bit = 1 << len(self.points)
        limit = self.stride if self.upscale or self.counted else 64 if self.vram else 32
        require(bit < 1 << limit, 'Shader exceeds the trace word')
        self.points.append((metric, [line, col, line, col + len(text), label], bit))
        return bit

    def counter(self, bit):
        return f'atomicAdd(m64Probe[{self.stride}u * ({self.index}) + {bit.bit_length() - 1}u], 1u)'

    def probe(self, bit):
        if self.counted or self.upscale:
            self.output.append(self.counter(bit) + ';')
        elif self.es:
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
            if re.fullmatch(r'uvec[34] \w+;', self.peek()):  # No initializer or executable operation.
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

    def loop(self, variable, start, condition):
        initializer = f'int {variable} = {start}'
        increment = f'{variable}++'
        require(self.peek() == f'for ({initializer}; {condition}; {increment})', 'Unsupported loop header')
        init = self.site('statements', 'init', initializer)
        test = self.site('statements', 'test', condition)
        yes = self.site('branches', 'true', condition)
        no = self.site('branches', 'false', condition)
        step = self.site('statements', 'step', increment)
        self.take()
        # Preserve scope and evaluate each probe immediately before its expression.
        self.output.append(f'for (int {variable} = ({self.counter(init)}, {start}); '
                           f'({self.counter(test)}, {condition}); ({self.counter(step)}, {increment}))')
        require(self.peek() == '{', 'Missing loop body')
        _, body = self.arm(yes)
        # The only exit from these restricted loops is the false edge.
        self.probe(no)
        self.loops[init] = test, yes, no, step, body
        return init, None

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
        elif self.upscale and re.fullmatch(r'(?:copy|update)_rdram_(?:8|16|32)\((?:color|depth)_index\);', text):
            callee = calls[0]
        elif self.fetch and re.fullmatch(r'check_neighbor\(\w+(?:, \w+){4}\);', text):
            callee = 'check_neighbor'
        elif self.fetch and 'fetch_color_offset' in calls and not conditional:
            callee = 'fetch_color_offset'
        elif self.counted and re.fullmatch(r'swap\(\w+, \w+\);', text):
            callee = 'swap'
        elif self.counted and re.fullmatch(r'uint \w+ = median3\([\w., ]+\);', text):
            callee = 'median3'
        if callee:
            require(callee in self.functions, 'Forward or recursive shader call')
            calls.remove(callee)
        require(not re.search(r'\?|&&|\|\||\^\^|#|\b(?:for|while|do|switch|discard|break|continue)\b', text)
                and set(calls) <= self.builtins, f'Unmapped expression at {line}:{col}: {text}')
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
        returning = re.fullmatch(r'return(?: \w+)?;', text) or (
            self.fetch and text == 'return texelFetch(uAAInput, pix + offset, 0);')
        require(returning or (callee and callee != 'fetch_color_offset')
                or re.fullmatch(r'(?:\w+\s+)?\w+(?:\.\w+|\[[^;{}]+\])?\s*(?:[+*&]|>>)?=\s*[^;{}]+;', text)
                or (self.upscale and re.fullmatch(r'\w+\.elems\[[^;{}]+\] = [^;{}]+;', text))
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


class ViFilter(Shader):
    counted = True

    def __init__(self, path, dual):
        self.fetch = path.name == 'vi_fetch.frag'
        self.dual = dual
        self.kind = 'fetch' if self.fetch else 'divot'
        self.stride = 96 if self.fetch else 64
        self.headers = VRAM_HEADERS | VI_DEBUG if self.fetch else VI_DEBUG
        self.builtins = FETCH_BUILTINS if self.fetch else BUILTINS
        self.loops = {}
        self.trips = {}
        self.dither_depth = 0
        self.outcomes = {}
        source = path.read_bytes()
        require(b'GENERIC_MESSAGE' not in source, 'Unmapped VI debug code')
        # Compile the original with the actual macro; for probes select the
        # same sections without moving source locations.
        lines = source.splitlines(keepends=True)
        guarded = False
        guards = 0
        for i, line in enumerate(lines):
            if line.strip() == b'#if defined(FETCH_BUG) && FETCH_BUG':
                require(not guarded, 'Nested VI guard')
                guarded = True
                guards += 1
            elif guarded and line.strip() == b'#endif':
                guarded = False
            elif not guarded:
                continue
            else:
                require(not line.lstrip().startswith(b'#'), 'Unknown VI directive')
                if dual:
                    continue
            lines[i] = b'\n'
        require(not guarded and guards == (9 if self.fetch else 2), 'Incomplete VI guard mapping')
        super().__init__(b''.join(lines), 'frag', False, path.parent, original=source)
        if dual:
            self.original = self.original.replace(b'#version 450', b'#version 450\n#define FETCH_BUG 1', 1)
        if self.fetch:
            require(len(self.loops) == 2 and len(self.outcomes) == 3, 'Incomplete VI fetch control flow')
        self.trace = struct.Struct(f'<{self.invocations * self.stride}I')

    def statement(self):
        text = self.peek()
        if self.fetch and text.startswith('for '):
            require(self.dither_depth < 2, 'Unexpected dither loop nesting')
            variable, bound = ('x', 1) if self.dither_depth else ('y', 0)
            self.dither_depth += 1
            init, action = self.loop(variable, -1, f'{variable} <= {bound}')
            self.dither_depth -= 1
            self.trips[init] = bound + 2
            return init, action
        if self.dither_depth:
            require(not re.search(r'\breturn\b|\+\+|--|^[xy]\s*[+*&]?=', text), 'Unmapped dither loop control')
        bit, action = super().statement()
        if self.fetch and text in ('if (candidate.a == 7u)', 'if (mid_pixel.a != 7u)', 'if (DITHER_ENABLE)'):
            require(text not in self.outcomes, 'Ambiguous VI filter branch')
            self.outcomes[text] = tuple(edge for edge, _ in action)
        return bit, action

    def validate_fetch(self, name, expected, words):
        for lane in range(self.invocations):
            start = lane * self.stride
            partial = expected[4 * lane + 3] != 7
            dither = name.endswith('-dither')
            # Each partially covered pixel has five full neighbors. In the
            # second attachment the horizontal repeats add one, then two.
            full = (5 + (lane + 1 if self.dual else 0)) if partial else 0
            visits = (8 if self.dual else 6) if partial else 0
            for condition, counts in (
                ('if (candidate.a == 7u)', (full, visits - full)),
                ('if (mid_pixel.a != 7u)', (partial, not partial)),
                ('if (DITHER_ENABLE)', (not partial and dither, not partial and not dither)),
            ):
                actual = tuple(words[start + bit.bit_length() - 1] for bit in self.outcomes[condition])
                require(actual == counts, f'{name}: wrong VI fetch path in lane {lane}: {condition}')

    def metrics(self, words):
        require(len(words) == (2 if self.fetch else 1) * self.invocations * self.stride, 'Missing VI fragments')
        totals = defaultdict(int)
        for start in range(0, len(words), self.stride):
            counts = {1 << i: n for i, n in enumerate(words[start:start + self.stride])}
            calls = defaultdict(int, main=1)

            def walk(body, count):
                for index, (bit, action) in enumerate(body):
                    require(counts[bit] == count, f'Inconsistent {self.kind} statement count')
                    if bit in self.loops:
                        test, yes, no, step, child = self.loops[bit]
                        visits = count * self.trips[bit]
                        require([counts[b] for b in (test, yes, no, step)] == [visits + count, visits, count, visits],
                                'Inconsistent dither loop counters')
                        walk(child, visits)
                    elif action == 'return':
                        require(index == len(body) - 1, 'Unsupported nonterminal VI return')
                    elif isinstance(action, str):
                        calls[action] += count
                    elif action:
                        require(sum(counts[b] for b, _ in action) == count, 'Missing VI branch outcome')
                        for edge, child in action:
                            walk(child, counts[edge])

            # Calls only reach earlier declarations; validate repeated helper
            # entries against actual call-site counts, not a set of hit bits.
            for name, (entry, body) in reversed(self.functions.items()):
                require(counts[entry] == calls[name], f'Inconsistent {self.kind} call count')
                walk(body, calls[name])
            require(not any(words[start + len(self.points):start + self.stride]), 'Unknown VI counters')
            for bit, value in counts.items():
                totals[bit] += value
        return counted_metrics(self.points, totals)


class ViScale(Shader):
    # vi_scale is a single-output pass. FETCH_BUG is a specialization
    # constant (id 2), not a preprocessor dual-output guard: the plain
    # variant blanks its block, the fetch-bug variant keeps the interior
    # unconditional (the `if` line and braces are blanked), mirroring the
    # ViFilter guard stripping. VI_STATUS (id 1) varies per dispatch.
    counted = True
    scale = True
    builtins = SCALE_BUILTINS

    def __init__(self, path, dual):
        self.dual = dual
        self.kind = 'scale-fetch' if dual else 'scale'
        self.stride = 96
        self.headers = VRAM_HEADERS | VI_DEBUG | {
            'noise.h': '4ac0a8e35a4923e5da9028f6a89f6166e6a3704793419b9b7ca824ad14db1a84'}
        self.loops = {}
        self.outcomes = {}
        source = path.read_bytes()
        require(b'GENERIC_MESSAGE' not in source, 'Unmapped VI scale debug code')
        lines = source.splitlines(keepends=True)
        start = next((i for i, line in enumerate(lines) if line.strip() == b'if (FETCH_BUG)'), None)
        require(start is not None and lines[start + 1].strip() == b'{', 'Unmapped FETCH_BUG guard in vi_scale')
        indent = lines[start][:len(lines[start]) - len(lines[start].lstrip())]
        end = next((i for i in range(start + 2, len(lines))
                    if lines[i].strip() == b'}' and lines[i].startswith(indent)
                    and not lines[i].startswith(indent + b' ')), None)
        require(end is not None, 'Unmapped FETCH_BUG guard in vi_scale')
        if dual:
            for i in (start, start + 1, end):
                lines[i] = b'\n'
        else:
            for i in range(start, end + 1):
                lines[i] = b'\n'
        super().__init__(b''.join(lines), 'frag', False, path.parent, original=source)
        require(self.fetch_const_seen and {'vi_lerp', 'integer_gamma', 'main'} <= set(self.functions),
                'Incomplete VI scale mapping')
        require(len(self.outcomes.get('if (GAMMA_DITHER)', ())) == 3, 'Incomplete VI scale gamma branches')
        if dual:
            require(len(self.outcomes.get('if (coord.y != 0 && base_coord.y == prev_y && base_coord.y != next_y)',
                                          ())) == 1, 'Incomplete VI scale fetch-bug branch')
        self.trace = struct.Struct(f'<{self.invocations * self.stride}I')

    def _simple(self, action=None):
        bit = self.site('statements', 'statement')
        self.probe(bit)
        self.output.append(self.take())
        return bit, action

    def statement(self):
        text = self.peek()
        if text == 'discard;':
            return self._simple('discard')
        if text.startswith('return (a +'):
            require(text == 'return (a + (((b - a) * l + 16u) >> 5u)) & 0xffu;', 'Unmapped VI scale lerp return')
            return self._simple('return')
        if text == 'res = uvec3(':
            rows = self.code[self.pos:self.pos + 4]
            require([row[2] for row in rows] == [
                'res = uvec3(', 'texelFetch(uGammaTable, int(color.r)).r,',
                'texelFetch(uGammaTable, int(color.g)).r,',
                'texelFetch(uGammaTable, int(color.b)).r);'], 'Unmapped VI scale gamma row')
            bits = []
            for line, col, row in rows:
                bit = 1 << len(self.points)
                require(bit < 1 << self.stride, 'Shader exceeds the trace word')
                self.points.append(('statements', [line, col, line, col + len(row), 'statement'], bit))
                bits.append(bit)
            for bit in bits:
                self.probe(bit)
            for _ in rows:
                self.output.append(self.take())
            return bits[0], ('multi', tuple(bits[1:]))
        if text == 'reseed_noise(coord.x, coord.y, registers.frame_count);':
            return self._simple()
        callee = re.fullmatch(r'\w+ = (vi_lerp|integer_gamma)\([\w., ]+\);', text)
        if callee:
            require(callee[1] in self.functions, 'Forward or recursive VI scale call')
            return self._simple(callee[1])
        if text == 'if (coord.y != 0 && base_coord.y == prev_y && base_coord.y != next_y)':
            # The sole admitted short-circuit condition: one if with two
            # edges for the whole conjunction. Any other && is rejected.
            bit = self.site('statements', 'if')
            self.probe(bit)
            yes = self.site('branches', 'true')
            no = self.site('branches', 'false')
            self.output.append(self.take())
            then = self.arm(yes)
            self.output.append('else')
            otherwise = self.arm(no, False)
            self.outcomes.setdefault(text, []).append((yes, no))
            return bit, (then, otherwise)
        bit, action = super().statement()
        if text.startswith('if ') and isinstance(action, tuple):
            self.outcomes.setdefault(text, []).append(tuple(edge for edge, _ in action))
        return bit, action

    @staticmethod
    def _config(name):
        return {'fetch': '-fetch' in name, 'aa': '-aa' in name, 'gamma': '-gamma' in name,
                'dither': '-gammadither' in name or '-partial' in name, 'serrate': '-serrate' in name}

    def validate_scale(self, name, expected, words):
        cfg = self._config(name)
        require(cfg['fetch'] == self.dual, f'{name}: VI scale variant/name mismatch')
        x_add = 1536 if cfg['aa'] else 1024
        y_add = 512 if cfg['aa'] and cfg['fetch'] else 1536 if cfg['aa'] else 1024
        serrate_text = 'if ((coord.y & registers.serrate_mask) != registers.serrate_select)'
        bug_text = 'if (coord.y != 0 && base_coord.y == prev_y && base_coord.y != next_y)'
        for lane in range(self.invocations):
            x, y = lane % 2, lane // 2
            discard = cfg['serrate'] and (y & 1) != 0
            live = not discard
            coord_y = y >> 1 if cfg['serrate'] else y
            yy = coord_y * y_add
            bug = (coord_y != 0 and (yy >> 10) == ((yy - y_add) >> 10) and (yy >> 10) != ((yy + y_add) >> 10))

            def pair(active, outcome):
                return (int(active and outcome), int(active and not outcome))

            wanted = {
                serrate_text: [pair(True, discard)],
                'if (GAMMA_DITHER)': [pair(live and cfg['gamma'], cfg['dither']),
                                      pair(live, cfg['dither']),
                                      pair(live and not cfg['gamma'], cfg['dither'])],
                'if (SCALE_AA)': [pair(live, cfg['aa'])],
                'if (GAMMA_ENABLE)': [pair(live, cfg['gamma'])],
            }
            if self.dual:
                wanted[bug_text] = [pair(live, bug)]
            start = lane * self.stride
            for condition, outcomes in wanted.items():
                mapped = self.outcomes.get(condition, [])
                require(len(mapped) == len(outcomes), f'{name}: unmapped VI scale branch: {condition}')
                for index, want in enumerate(outcomes):
                    actual = tuple(words[start + bit.bit_length() - 1] for bit in mapped[index])
                    require(actual == want, f'{name}: wrong VI scale path in lane {lane}: {condition}')

    def metrics(self, words):
        require(words and len(words) % (self.invocations * self.stride) == 0, 'Missing VI scale fragments')
        totals = defaultdict(int)
        for start in range(0, len(words), self.stride):
            counts = {1 << i: n for i, n in enumerate(words[start:start + self.stride])}
            calls = defaultdict(int, main=1)

            def walk(body, count):
                returned = 0
                for bit, action in body:
                    require(counts[bit] == count, 'Inconsistent scale statement count')
                    if isinstance(action, tuple) and action and action[0] == 'multi':
                        for extra in action[1]:
                            require(counts[extra] == count, 'Inconsistent scale gamma row count')
                    elif action in ('return', 'discard'):
                        returned += count
                        count = 0
                    elif isinstance(action, str):
                        calls[action] += count
                    elif action:
                        require(sum(counts[b] for b, _ in action) == count, 'Missing VI scale branch outcome')
                        exits = sum(walk(child, counts[edge]) for edge, child in action)
                        returned += exits
                        count -= exits
                return returned

            for name, (entry, body) in reversed(self.functions.items()):
                require(counts[entry] == calls[name], 'Inconsistent scale call count')
                walk(body, calls[name])
            require(not any(words[start + len(self.points):start + self.stride]), 'Unknown VI scale counters')
            for bit, value in counts.items():
                totals[bit] += value
        return counted_metrics(self.points, totals)


def counted_metrics(points, totals):
    result = {'lines': [], 'statements': [], 'branches': [], 'functions': [], 'na': {}}
    lines = defaultdict(int)
    for metric, span, bit in points:
        result[metric].append(span + [totals[bit]])
        # A loop header contains multiple statements. The test runs once
        # more than the increment; it also covers a zero-trip loop.
        lines[span[0]] = max(lines[span[0]], totals[bit])
    result['lines'] = [[line, 0, line, 0, 'glsl', hits] for line, hits in lines.items()]
    return result


class UpscaleDomain(Shader):
    upscale = True
    builtins = UPSCALE_BUILTINS
    stride = 96

    def __init__(self, path):
        self.headers = {'small_types.h': VRAM_HEADERS['small_types.h']}
        self.pre = path.name == 'update_upscaled_domain_pre.comp'
        if not self.pre:
            self.headers['fb_formats.h'] = '9fcce838f9491ad657650a7858c6fe7825d31022157b66886af1bf03bfdfd4fe'
        self.loops = {}
        self.in_loop = False
        self.cases = []
        self.outcomes = defaultdict(list)
        super().__init__(path.read_bytes(), 'comp', False, path.parent)
        require(len(self.cases) == 3 and len(self.loops) == (3 if self.pre else 0), 'Incomplete upscale control flow')
        self.invocations = 8
        self.trace = struct.Struct(f'<{self.invocations * self.stride}I')

    def statement(self):
        text = self.peek()
        if self.in_loop:
            require(not re.search(r'\b(?:switch|for|return)\b', text), 'Unsupported sample loop control flow')
        if text == 'switch (FB_SIZE_LOG2)':
            switch = self.site('statements', 'switch')
            self.probe(switch)
            self.output.append(self.take())
            require(self.take() == '{', 'Missing pixel-size switch body')
            self.output.append('{')
            # FB_SIZE_LOG2 is specialized only to 0, 1 or 2. Each source arm
            # has its own label, call and explicit break, without fallthrough.
            for size in range(3):
                require(self.peek() == f'case {size}:', 'Unmapped pixel-size case')
                edge = self.site('branches', f'case {size}')
                self.output.append(self.take())
                self.probe(edge)
                call = super().statement()
                require(isinstance(call[1], str) and call[1].endswith(f'_rdram_{8 << size}'),
                        'Unexpected pixel-size callee')
                require(self.peek() == 'break;', 'Unsupported pixel-size fallthrough')
                stop = self.site('statements', 'break')
                self.probe(stop)
                self.output.append(self.take())
                self.cases.append((edge, [call, (stop, None)]))
            require(self.take() == '}', 'Unmapped pixel-size arm')
            self.output.append('}')
            return switch, self.cases

        if text == 'for (int i = 0; i < NUM_SAMPLES; i++)':
            self.in_loop = True
            loop = self.loop('i', 0, 'i < NUM_SAMPLES')
            self.in_loop = False
            return loop

        bit, action = super().statement()
        if isinstance(action, tuple):
            self.outcomes[text].append(action[0][0])
        return bit, action

    def validate_dispatch(self, name, words):
        size = {'8': 0, '16': 1, '32': 2}[name.rsplit('-', 1)[1]]
        for lane in range(self.invocations):
            start = lane * self.stride
            counts = {1 << i: n for i, n in enumerate(words[start:start + self.stride])}
            require(not any(words[start + len(self.points):start + self.stride]), 'Unknown upscale counters')
            calls = defaultdict(int, main=1)

            def walk(body, count):
                returned = 0
                for bit, action in body:
                    require(counts[bit] == count, 'Inconsistent upscale statement count')
                    if bit in self.loops:
                        test, yes, no, step, child = self.loops[bit]
                        require([counts[b] for b in (test, yes, no, step)] == [5 * count, 4 * count, count, 4 * count],
                                'Inconsistent sample loop counters')
                        require(not walk(child, counts[yes]), 'Early return from sample loop')
                    elif action == 'return':
                        returned += count
                        count = 0
                    elif isinstance(action, str):
                        calls[action] += count
                    elif action:
                        require(sum(counts[b] for b, _ in action) == count, 'Missing upscale branch outcome')
                        exits = sum(walk(child, counts[edge]) for edge, child in action)
                        returned += exits
                        count -= exits
                return returned

            for function, (entry, body) in reversed(self.functions.items()):
                require(counts[entry] == calls[function], 'Inconsistent upscale call count')
                walk(body, calls[function])

            # Structural validation alone would accept another lane's valid
            # trace. Check the specialized format, bounds, and changed pixels
            # independently of the output bytes, before merging dispatches.
            active = lane < 4
            require(counts[self.cases[size][0]] == active, f'{name}: wrong upscale specialization or lane')
            expected = {'if (index >= registers.num_pixels)': not active,
                        'if (!COLOR_DEPTH_ALIAS)': active and size == 1}
            if self.pre:
                changed = (1, 2, 2, 2) if size == 1 else (1, 1, 1, 0)
                expected['if (real_word != reference_word)'] = changed[lane] if active else 0
                expected['if ((index & 1u) != 0u)'] = 4 if size == 0 and lane == 1 else 0
            for condition, hits in expected.items():
                require(condition in self.outcomes and sum(counts[b] for b in self.outcomes[condition]) == hits,
                        f'{name}: inconsistent {condition} in lane {lane}')

    def metrics(self, words):
        totals = {bit: sum(words[i] for i in range(slot, len(words), self.stride))
                  for slot, (_, _, bit) in enumerate(self.points)}
        return counted_metrics(self.points, totals)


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
                if src.name in ('vi_divot.frag', 'vi_fetch.frag'):
                    mapped[path] = ViFilter(src, variant == 'vulkan-vi-fetch-bug')
                elif src.name == 'vi_scale.frag':
                    mapped[path] = ViScale(src, variant == 'vulkan-vi-fetch-bug')
                elif variant == 'vulkan-upscale':
                    mapped[path] = UpscaleDomain(src)
                else:
                    mapped[path] = Shader(src.read_bytes(), stage, variant == 'gles300',
                                          src.parent if src.name == 'extract_vram.comp' else None)
            shaders[path] = mapped[path]
        digest = sha256(f'{variant}/{name}'.encode())
        for path, shader in shaders.items():
            digest.update(path.encode())
            digest.update(sha256(shader.source).digest())
            if shader.vram or shader.counted or shader.upscale:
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
                            target = ['--target-env', 'vulkan1.2'] if shader.vram or shader.upscale else []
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
            if shader.upscale:
                shader.validate_dispatch(name, words)
            if shader.fetch:
                shader.validate_fetch(name, expected, words)
            if shader.scale:
                shader.validate_scale(name, expected, words)
            traces[path, shader].extend(words)
            offset += shader.trace.size
    require(set(out.glob('*.bin')) == files, 'Unexpected shader readback')
    for (path, shader), words in traces.items():
        result[path] = shader.metrics(words)
    return result
