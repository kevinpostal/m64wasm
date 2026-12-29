"""Collect Clang source-based coverage for the native unit targets."""

import json
import os
import re
import shlex
import shutil
import subprocess
import tempfile
from bisect import bisect_right
from collections import Counter
from pathlib import Path


CXD4 = "m64-webui/code/src/mupen64plus-rsp-cxd4/"
# Match the actual test executable's ELF class and e_machine, not just the
# host CPU. The i686 binary exercises the 32-byte allocator on a 64-bit host.
X86_BUILDS = {
    "clang18-linux-x86-64-sse2": (["-DTEST_SSE2=ON", "-DCMAKE_C_FLAGS=-m64"], 2, 62),
    "clang18-linux-i686": (["-DCMAKE_C_FLAGS=-m32 -march=i686"], 1, 3),
}


def _targets(paths, variant):
    if variant == "cxd4-portable":
        # rsp.c is a single translation unit including all VU and SU sources.
        return {"cxd4": CXD4 + "rsp.c"}
    units = [path for path in paths if path.endswith(".c")]
    targets = {Path(path).stem: path for path in units}
    if len(targets) != len(units):
        raise ValueError("Ambiguous native target names")
    return targets


def _tool(name):
    command = shutil.which(name + "-18") or name
    version = subprocess.check_output([command, "--version"], text=True)
    if "version 18." not in version:
        raise ValueError(f"{name} 18 required, found {version.splitlines()[0]}")
    return command


def collect(root: Path, out: Path, paths: list[str], variant: str):
    cpu = variant.endswith("-interpreter")
    targets = {"interpreter": None} if cpu else _targets(paths, variant)
    clang, profdata, cov = map(_tool, ("clang", "llvm-profdata", "llvm-cov"))
    with tempfile.TemporaryDirectory(prefix="m64-native-") as scratch:
        build = Path(scratch)
        subprocess.run(["cmake", "-G", "Ninja", "-S", root / "m64-webui/test/native",
                        "-B", build, f"-DCMAKE_C_COMPILER={clang}",
                        *(X86_BUILDS[variant][0] if variant in X86_BUILDS else []),
                        f"-DHAVE_OPENGLES={'ON' if 'gles' in variant else 'OFF'}",
                        f"-DHAVE_THR_AL={'ON' if 'thr' in variant else 'OFF'}"], check=True)
        subprocess.run(["cmake", "--build", build, "--target",
                        *(f"{name}_test" for name in targets)], check=True)

        # Reuse the target's actual preprocessor flags, including SDK and defines.
        commands = json.loads((build / "compile_commands.json").read_bytes())
        for name, path in targets.items():
            if not cpu:
                unit, = (c for c in commands if Path(c["file"]) == root / path
                         and "-fcoverage-mapping" in c["command"])
                args = shlex.split(unit["command"])
                output = args.index("-o")
                del args[output:output + 2]
                args.remove("-c")
                with (out / f"{name}.ast.json").open("wb") as ast:
                    subprocess.run([*args, "-fsyntax-only", "-Xclang", "-ast-dump=json"],
                                   cwd=unit["directory"], stdout=ast, check=True)
            if variant in X86_BUILDS:
                with (build / f"{name}_test").open("rb") as binary:
                    (out / f"{name}.elf-header").write_bytes(binary.read(20))
            env = {**os.environ, "LLVM_PROFILE_FILE": str(build / f"{name}-%p.profraw")}
            test = variant if cpu else name
            subprocess.run(["ctest", "--test-dir", build, "--output-on-failure", "--no-tests=error",
                            "-R", f"^{test}$"], env=env, check=True)
            profile, = build.glob(f"{name}-*.profraw")
            merged = out / f"{name}.profdata"
            subprocess.run([profdata, "merge", "-sparse", profile, "-o", merged], check=True)
            with (out / f"{name}.llvm.json").open("wb") as report:
                subprocess.run([cov, "export", build / f"{name}_test", f"-instr-profile={merged}"],
                               stdout=report, check=True)


def _directive_lines(source):
    # A directive is a logical line whose first token is '#' outside any
    # comment or literal continuing from a previous line. Track just the
    # lexical state at each line start; literals closed on the same line
    # need no cross-line handling beyond an escaped splice.
    lines = set()
    state = None
    for number, line in enumerate(source.splitlines(), 1):
        if state is None and line.lstrip().startswith(b"#"):
            lines.add(number)
        index = 0
        while index < len(line):
            if state == b"comment":
                end = line.find(b"*/", index)
                if end < 0:
                    break
                state, index = None, end + 2
            elif state == b"string":
                if line[index:index + 1] == b"\\":
                    index += 2
                elif line[index:index + 1] == b'"':
                    state, index = None, index + 1
                else:
                    index += 1
            elif state == b"char":
                if line[index:index + 1] == b"\\":
                    index += 2
                elif line[index:index + 1] == b"'":
                    state, index = None, index + 1
                else:
                    index += 1
            elif state is not None:  # C++ raw string terminator, e.g. b')x"'
                end = line.find(state, index)
                if end < 0:
                    break
                state, index = None, end + len(state)
            elif line[index:index + 2] == b"//":
                break
            elif line[index:index + 2] == b"/*":
                state, index = b"comment", index + 2
            elif line[index:index + 1] == b'"':
                state, index = b"string", index + 1
            elif line[index:index + 1] == b"'" and not (
                    index and line[index - 1:index].isdigit()
                    and line[index + 1:index + 2].isdigit()):
                state, index = b"char", index + 1
            else:
                raw = re.match(rb'(?:u8|u|U|L)?R"([^ \t()\\]{0,16})\(', line[index:])
                if raw and not (index and (line[index - 1:index].isalnum()
                                           or line[index - 1:index] == b"_")):
                    state, index = b")" + raw[1] + b'"', index + raw.end()
                else:
                    index += 1
        if state == b"char" or (state == b"string"
                                and (len(line) - len(line.rstrip(b"\\"))) % 2 == 0):
            state = None
    return lines


def _line_points(segments, line_count, excluded=frozenset()):
    # LLVM LineCoverageStats: a wrapped count survives across lines. Only
    # non-gap region entries can raise it; a leading skipped region wins.
    # Callers exclude segment-less directive lines: a wrapped count from
    # the neighbouring region boundary is their only evidence, and the
    # preprocessor line itself executes nothing. Wrapped state still
    # propagates through them to the following code lines.
    points, skipped = [], []
    wrapped = -1
    index = 0
    for line in range(1, line_count + 1):
        count = wrapped
        skipped_region = False
        last_column = 0
        while index < len(segments) and segments[index][0] == line:
            _, column, hits, active, entry, gap = segments[index]
            # Blank lines can open and close a skipped region at column 1.
            if column < 1 or column < last_column or type(hits) is not int or hits < 0:
                raise ValueError(f"Invalid coverage segment on line {line}")
            if not last_column and entry and not active:
                skipped_region = True
            if active and entry and not gap:
                count = max(count, hits)
            wrapped = hits if active else -1
            last_column = column
            index += 1
        if not skipped_region and count >= 0:
            (skipped if line in excluded else points).append(
                [line, 0, line, 0, "line", count])
    if index != len(segments):
        raise ValueError("Unordered or out-of-source coverage segments")
    return points, skipped


def _ast_sites(ast, source, path):
    # Clang AST offsets and LLVM columns are both measured in source bytes.
    starts = [0]
    starts.extend(i + 1 for i, byte in enumerate(source) if byte == 10)

    def coordinate(offset):
        line = bisect_right(starts, offset)
        return line, offset - starts[line - 1]

    def span(node):
        begin = node["range"]["begin"]
        end = node["range"]["end"]
        # A whole macro-generated body is mapped to its spelling and
        # discriminated by function name; a literal like NULL instead ends
        # at the call-site token, not the definition in a system header.
        location = "spellingLoc" if node["kind"] == "CompoundStmt" else "expansionLoc"
        begin = begin.get(location, begin)
        end = end.get(location, end)
        return (*coordinate(begin["offset"]), *coordinate(end["offset"] + end["tokLen"]))

    def has_default(node):
        # Stacked labels nest in Clang's AST (case A: default: ...).
        # A nested switch owns its own labels, never the outer default.
        if node.get("kind") == "SwitchStmt":
            return False
        return node.get("kind") == "DefaultStmt" or any(
            has_default(child) for child in node.get("inner", ()))

    def system_expansion(node):
        # True only when the whole spelled range is in a system header and
        # the expansion collapses to the macro-name token (fortified
        # strlcpy calls, glibc isspace): LLVM emits no branch records for
        # such subtrees or for user expressions passed as their macro
        # arguments. A user operator on system macro operands
        # (errno == EEXIST, ERRNO_LIKE == ERRVAL ? ...) starts at a system
        # operand but spans real user tokens, so it keeps its branch.
        range_ = node.get("range", {})
        if not all("/usr/include/" in range_.get(end, {}).get("spellingLoc", {}).get("file", "")
                   for end in ("begin", "end")):
            return False
        begin = range_["begin"].get("expansionLoc", range_["begin"])
        end = range_["end"].get("expansionLoc", range_["end"])
        return end["offset"] + end.get("tokLen", 1) - begin["offset"] == begin.get("tokLen", 1)

    def decisions(node):
        if system_expansion(node):
            return
        kind = node.get("kind")
        children = node.get("inner", [])
        if kind == "CaseStmt":
            # LLVM covers the label up to (but not including) the colon.
            yield (*span(node)[:2], *span(children[0])[2:])
        elif kind == "DefaultStmt":
            line, col = span(node)[:2]
            yield (line, col, line, col + len("default"))
        elif kind == "SwitchStmt":
            if not has_default(children[-1]):
                # An implicit default gets a branch at the selector expression.
                yield span(children[0])
        if kind in ("BinaryConditionalOperator", "IndirectGotoStmt"):
            raise ValueError(f"Unsupported native decision: {kind}")
        if kind in ("IfStmt", "WhileStmt", "ForStmt", "DoStmt", "ConditionalOperator"):
            index = {"DoStmt": -1, "ForStmt": 2}.get(kind, 0)
            # LLVM excludes checks spelled inside libc's fortify and assert
            # macros. Project-defined assertions are separate obligations.
            spelling = node["range"]["begin"].get("spellingLoc", {}).get("file", "")
            libc = ".sdk/usr/include/secure/" in spelling or spelling.endswith("/usr/include/assert.h")
            if children[index] and not libc:
                yield from conditions(children[index])
        elif children and (kind in ("ReturnStmt", "VarDecl") or node.get("opcode") == "="):
            # A short circuit is also a decision when its value is returned
            # or stored, even with the implicit conversion from int to bool.
            value = children[-1]
            while value["kind"] in ("ImplicitCastExpr", "ParenExpr"):
                value = value["inner"][0]
            if value.get("opcode") in ("&&", "||"):
                yield from conditions(value)
        for child in children:
            yield from decisions(child)

    def conditions(node):
        if node.get("opcode") in ("&&", "||"):
            for child in node["inner"]:
                yield from conditions(child)
        elif node["kind"] == "ParenExpr" and node["inner"][0].get("opcode") in ("&&", "||"):
            yield from conditions(node["inner"][0])
        elif not system_expansion(node):
            # A condition spelled entirely inside a system macro (glibc
            # isspace/isgraph) gets no LLVM branch; its span collapses to
            # the macro name at the call site.
            yield span(node)

    bodies = {}
    # Clang omits repeated file names. Keep the originating build's path
    # independent of the directory into which CI downloads the artifact.
    filename = ""
    for decl in ast["inner"]:
        loc = decl.get("loc", {})
        # CXD4 names its operations through macros defined in vu.h, but the
        # bodies belong to the included .c files at the expansion sites.
        loc = loc.get("expansionLoc", loc)
        if "file" in loc:
            filename = os.path.normpath(loc["file"])
        if decl["kind"] != "FunctionDecl" or not filename.endswith("/" + path):
            continue
        for body in decl.get("inner", []):
            if body["kind"] == "CompoundStmt":
                bodies[decl["name"]] = (span(body), Counter(decisions(body)))
    if not bodies:
        raise ValueError("No native function bodies in Clang AST")
    return bodies


def _span(region):
    start, col, end, end_col = region[:4]
    return start, col - 1, end, end_col - 1


# Repeated static inlines in unrelated TUs may be emitted without any
# branch records. Use the TU that explicitly takes their addresses. Other
# builds and executable macros have independent inventory obligations.
HEADER_TARGETS = {
    "m64-webui/code/src/libretro-common/include/string/stdstring.h": "audio_resampler",
    "m64-webui/code/src/libretro-common/include/retro_endianness.h": "rhash",
    "m64-webui/code/src/libretro-common/include/filters.h": "sinc_resampler",
    "m64-webui/code/src/libretro-common/include/retro_math.h": "sinc_resampler",
    "m64-webui/code/src/libretro-common/include/retro_timers.h": "features_cpu",
    "m64-webui/code/src/mupen64plus-rsp-hle/src/memory.h": "hle_memory",
    "m64-webui/code/src/mupen64plus-rsp-hle/src/arithmetics.h": "jpeg",
    "m64-webui/code/src/Graphics/3dmath.h": "3dmaths",
    "m64-webui/code/src/libretro-common/include/retro_miscellaneous.h": "3dmaths",
    "m64-webui/code/src/mupen64plus-core/src/main/util.h": "config",
    "m64-webui/code/src/mupen64plus-core/src/dd/dd_controller.h": "netplay",
    "m64-webui/code/src/mupen64plus-core/src/r4300/mi_controller.h": "mi_controller",
}


# These register headers define only address masks and shifts. LLVM excludes
# expansions from its file summary even when it emits raw segments for them.
# Count each expansion separately so reads cannot cover an untested write.
ADDRESS_HEADERS = {
    "m64-webui/code/src/mupen64plus-core/src/pi/cart_rom.h": "cart_rom",
    "m64-webui/code/src/mupen64plus-core/src/ri/rdram.h": "rdram",
    "m64-webui/code/src/mupen64plus-core/src/ri/ri_controller.h": "ri_controller",
}


def _address_macros(source, consumer, file, data):
    if file["branches"] or file["expansions"] or any(s["count"] for s in file["summary"].values()):
        raise ValueError("Unexpected executable sites in address header")
    definitions = {}
    for number, line in enumerate(source.splitlines(), 1):
        if not re.match(rb"\s*#\s*define\s+\w+\(", line):
            continue
        match = re.fullmatch(rb"#define (\w+)\(\w+\)\s+(\(\(\w+ & 0x[\da-f]+\)(?: >> \d+)?\))", line)
        if not match:
            raise ValueError("Unsupported address macro expression")
        definitions[number] = (match[1], match.start(2), match.end(2))
    expected = set()
    for number, line in enumerate(consumer.splitlines(), 1):
        for name, _, _ in definitions.values():
            for call in re.finditer(rb"\b" + name + rb"(?=\()", line):
                expected.add((number, call.start(), name))
    points = []
    totals = Counter()
    for fn in data["functions"]:
        for region in fn["regions"]:
            line, col, end, stop = _span(region)
            hits, index, _, kind = region[4:]
            if kind != 0 or fn["filenames"][index] != file["filename"]:
                continue
            name, start, finish = definitions[line]
            invocation, = [r for r in fn["regions"] if r[6:] == [index, 1]]
            call, column, _, _ = _span(invocation)
            site = (call, column, name)
            if (not index or line != end or (col, stop) != (start, finish)
                    or invocation[4] != hits or site not in expected):
                raise ValueError("Inconsistent address macro expansion")
            expected.remove(site)
            totals[line] += hits
            points.append([line, col, end, stop, f"{fn['name']}:{call}:{column}", hits])
    segments = []
    for number, (_, start, stop) in definitions.items():
        segments.extend([[number, start + 1, totals[number], True, True, False],
                         [number, stop + 1, 0, False, False, False]])
    if not points or expected or set(totals) != set(definitions) or segments != file["segments"]:
        raise ValueError("Missing or inconsistent address macro map")
    return {"lines": points, "functions": [], "branches": [],
            "na": {"functions": "Address expressions only; no LLVM function records",
                   "branches": "Mask and shift expressions have no conditional operators"}}


def _consumer_outside_points(file, data, source):
    # Outside-body macro expansion lines of this file as instantiated by a
    # non-owner TU. The designated owner TU supplies functions/branches
    # and its own lines; other consumers only contribute these disjoint
    # (or separately counted) definition-span line points to the record.
    expansions = Counter()
    spans = []
    for function in data["functions"]:
        if function["filenames"][0] == file["filename"] and function["regions"]:
            body = _span(function["regions"][0])
            spans.append((body[0], body[2]))
        for region in function["regions"]:
            if (region[5] and function["filenames"][region[5]] == file["filename"]
                    and region[7] == 0):
                for line in range(region[0], region[2] + 1):
                    expansions[line] += region[4]
    if not expansions:
        return {}
    segment_lines = {segment[0] for segment in file["segments"]}
    excluded = _directive_lines(source) - segment_lines
    lines, directives = _line_points(file["segments"], len(source.splitlines()), excluded)
    outside = {line: hits for line, hits in expansions.items()
               if not any(start <= line <= end for start, end in spans)}
    if outside:
        present = {p[0]: p[-1] for p in lines + directives}
        if {line: present.get(line) for line in outside} != outside:
            raise ValueError("Inconsistent macro expansion counts in consumer TU")
    return {p[0]: p[-1] for p in lines if p[0] in outside}


def normalize(root: Path, out: Path, paths: list[str], variant: str) -> dict:
    records = {}
    pending = {}
    cpu = variant.endswith("-interpreter")
    targets = {} if cpu else _targets(paths, variant)
    for target in (["interpreter"] if cpu else targets):
        if variant in X86_BUILDS:
            _, elf_class, machine = X86_BUILDS[variant]
            header = (out / f"{target}.elf-header").read_bytes()
            if header[:6] != b"\x7fELF" + bytes([elf_class, 1]) or header[18:] != bytes([machine, 0]):
                raise ValueError(f"{target}: wrong executable architecture for {variant}")
        report = json.loads((out / f"{target}.llvm.json").read_bytes())
        if report["type"] != "llvm.coverage.json.export" or report["version"] != "2.0.1":
            raise ValueError("Unsupported LLVM coverage export")
        data, = report["data"]
        if cpu:
            # Two consumers instantiate the instruction definitions with
            # different operands and dispatch. The merged file summary is
            # diagnostic only; never credit one expansion to both consumers.
            files = {f["filename"].removeprefix("/source/"): f for f in data["files"]}
            for path in paths:
                file = files[path]
                if not file["segments"] or not file["summary"]["lines"]["covered"]:
                    raise ValueError(f"Missing {variant} execution for {path}")
                records[path] = {"unmeasured": "LLVM merges instruction macro instances across "
                                 "both interpreters; interpreter.llvm.json is diagnostic only"}
            continue
        ast = json.loads((out / f"{target}.ast.json").read_bytes())
        for file in data["files"]:
            path = file["filename"].removeprefix("/source/")
            if path in HEADER_TARGETS and target != HEADER_TARGETS[path]:
                if path in paths:
                    merged = _consumer_outside_points(file, data, (root / path).read_bytes())
                    acc = pending.setdefault(path, Counter())
                    for line, hits in merged.items():
                        acc[line] += hits
                continue
            if path in ADDRESS_HEADERS and target == ADDRESS_HEADERS[path]:
                records[path] = _address_macros((root / path).read_bytes(),
                                                (root / targets[target]).read_bytes(), file, data)
                continue
            if path.endswith(".h") and not file["summary"]["lines"]["count"] and not file["branches"]:
                if path in paths:
                    records[path] = {"lines": [], "functions": [], "branches": [],
                                     "na": {"lines": "Macro-only on this target; no emitted sites",
                                            "functions": "Macro-only on this target; no emitted sites",
                                            "branches": "Macro-only on this target; no emitted sites"}}
                continue
            if path not in paths or path in records:
                raise ValueError(f"Unexpected native file or shared map: {path}")
            source = (root / path).read_bytes()
            bodies = _ast_sites(ast, source, path)
            records[path] = _normalize_file(file, bodies, data, source)
        # A macro-only header may not appear in the export at all.
        for path in paths:
            if path in HEADER_TARGETS and HEADER_TARGETS[path] == target and path not in records:
                records[path] = {"lines": [], "functions": [], "branches": [],
                                 "na": {"lines": "Macro-only on this target; no emitted sites",
                                        "functions": "Macro-only on this target; no emitted sites",
                                        "branches": "Macro-only on this target; no emitted sites"}}
    for path, acc in pending.items():
        if not acc:
            continue
        if path not in records:
            raise ValueError(f"Missing designated owner TU record for {path}")
        record = records[path]
        if "unmeasured" in record:
            continue
        lines = {p[0]: p for p in record["lines"]}
        for line, hits in acc.items():
            if line in lines:
                lines[line][-1] += hits
            else:
                lines[line] = [line, 0, line, 0, "line", hits]
        record["lines"] = [lines[line] for line in sorted(lines)]
        if record["lines"]:
            record["na"].pop("lines", None)
    return records


def _normalize_file(file, bodies, data, source):
    # A condition which is itself a macro can be mapped by LLVM to its
    # definition. Attribute it to the caller only when the expansion table,
    # function records and Clang decision span all identify the same site.
    macro_edges = Counter()
    for expansion in file["expansions"]:
        for branch in expansion["branches"]:
            call = expansion["source_region"]
            if call[5:] != [0, branch[6], 1] or expansion["filenames"][0] != file["filename"]:
                raise ValueError("Unmapped nested macro decision")
            macro_edges[tuple(call), tuple(branch), expansion["filenames"][branch[6]]] += 1
    functions = []
    branches = []
    mapped = Counter()
    expansions = Counter()
    for function in data["functions"]:
        if function["filenames"][0] != file["filename"]:
            continue
        name = function["name"]
        body = function["regions"][0]
        expected, conditions = bodies.pop(name.rsplit(":", 1)[-1])
        if (_span(body) != expected
                or body[4] != function["count"] or body[5:] != [0, 0, 0]):
            raise ValueError(f"Unmapped native body: {name}")
        functions.append([*expected, name, function["count"]])
        for branch in function["branches"]:
            if branch[7:] != [0, 4]:
                raise ValueError(f"Unsupported branch mapping in {name}")
            index = branch[6]
            if index:
                call, = [r for r in function["regions"] if r[5:] == [0, index, 1]]
                definition = function["filenames"][index]
                macro_edges[tuple(call), tuple(branch), definition] -= 1
                tag = f"{name}:{definition}:{branch[0]}:{branch[1]}"
                site = _span(call)
            else:
                mapped[tuple(branch)] += 1
                tag = name
                site = _span(branch)
            conditions[site] -= 1
            for edge, hits in zip(("true", "false"), branch[4:6], strict=True):
                branches.append([*site, f"{tag}:{edge}", hits])
        if any(conditions.values()):
            raise ValueError(f"Unmapped native condition in {name}")
    if bodies or any(macro_edges.values()) or mapped != Counter(map(tuple, file["branches"])):
        raise ValueError(f"Incomplete LLVM coverage map: {list(bodies)}")
    # An expansion may refer back to a macro defined in this source even
    # when the using functions live in another file of the TU (a header
    # macro instantiated by .c functions). It appears in file segments,
    # but not function totals. A multi-line macro definition contributes
    # every spanned line: LLVM's summary excludes the whole definition
    # span, while segment-less continuation lines inside bodies stay.
    for function in data["functions"]:
        for region in function["regions"]:
            if (region[5] and function["filenames"][region[5]] == file["filename"]
                    and region[7] == 0):
                for line in range(region[0], region[2] + 1):
                    expansions[line] += region[4]

    # Segment-less directive lines carry only a wrapped count from the
    # neighbouring region boundary; segmented lines (including macro
    # expansions spelled on a definition line) are never excluded here.
    segment_lines = {segment[0] for segment in file["segments"]}
    excluded = _directive_lines(source) - segment_lines
    lines, directives = _line_points(
        file["segments"], len(source.splitlines()), excluded)
    points = {"lines": lines, "functions": functions, "branches": branches}
    for metric, values in points.items():
        if metric == "lines" and expansions:
            # Keep the macro line in the report, including zero-hit macros.
            outside = {line: hits for line, hits in expansions.items()
                       if not any(start <= line <= end for start, _, end, *_ in functions)}
            if {p[0]: p[-1] for p in lines + directives if p[0] in outside} != outside:
                raise ValueError("Inconsistent macro expansion counts")
            values = [p for p in values if p[0] not in outside]
        else:
            outside = {}
        summary = file["summary"][metric]
        if metric == "functions":
            # LLVM groups functions spelled at the same macro definition.
            # Keep every named instantiation so a sibling cannot hide a miss.
            sites = {tuple(p[:4]) for p in values}
            hit = {tuple(p[:4]) for p in values if p[-1] > 0}
            if len(sites) != summary["count"] or len(hit) != summary["covered"]:
                raise ValueError("LLVM function sites do not reconcile")
            summary = file["summary"]["instantiations"]
        count, covered = summary["count"], summary["covered"]
        if metric == "lines":
            # LLVM counts the excluded directive lines; subtract exactly
            # those it counted, without double-counting a macro line.
            kept = [p for p in directives if p[0] not in outside]
            count -= len(kept)
            covered -= sum(point[-1] > 0 for point in kept)
        if (len(values) != count
                or any(type(point[-1]) is not int or point[-1] < 0 for point in values)
                or sum(point[-1] > 0 for point in values) != covered):
            raise ValueError(f"LLVM {metric} summary does not reconcile")
    if not lines:
        raise ValueError("Missing native line coverage")
    points["na"] = {} if branches else {"branches": "No decisions in Clang AST or LLVM mapping"}
    return points
