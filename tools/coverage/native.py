"""Collect Clang source-based coverage for the native unit targets."""

import json
import os
import shlex
import shutil
import subprocess
import tempfile
from bisect import bisect_right
from collections import Counter
from pathlib import Path


def _targets(paths):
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
    targets = {"interpreter": None} if cpu else _targets(paths)
    clang, profdata, cov = map(_tool, ("clang", "llvm-profdata", "llvm-cov"))
    with tempfile.TemporaryDirectory(prefix="m64-native-") as scratch:
        build = Path(scratch)
        subprocess.run(["cmake", "-G", "Ninja", "-S", root / "m64-webui/test/native",
                        "-B", build, f"-DCMAKE_C_COMPILER={clang}",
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


def _line_points(segments, line_count):
    # LLVM LineCoverageStats: a wrapped count survives across lines. Only
    # non-gap region entries can raise it; a leading skipped region wins.
    wrapped = -1
    index = 0
    for line in range(1, line_count + 1):
        count = wrapped
        skipped = False
        last_column = 0
        while index < len(segments) and segments[index][0] == line:
            _, column, hits, active, entry, gap = segments[index]
            # Blank lines can open and close a skipped region at column 1.
            if column < 1 or column < last_column or type(hits) is not int or hits < 0:
                raise ValueError(f"Invalid coverage segment on line {line}")
            if not last_column and entry and not active:
                skipped = True
            if active and entry and not gap:
                count = max(count, hits)
            wrapped = hits if active else -1
            last_column = column
            index += 1
        if not skipped and count >= 0:
            yield [line, 0, line, 0, "line", count]
    if index != len(segments):
        raise ValueError("Unordered or out-of-source coverage segments")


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

    def decisions(node):
        kind = node.get("kind")
        children = node.get("inner", [])
        if kind == "CaseStmt":
            # LLVM covers the label up to (but not including) the colon.
            yield (*span(node)[:2], *span(children[0])[2:])
        elif kind == "DefaultStmt":
            line, col = span(node)[:2]
            yield (line, col, line, col + len("default"))
        elif kind == "SwitchStmt":
            if not any(item["kind"] == "DefaultStmt" for item in children[-1]["inner"]):
                # An implicit default gets a branch at the selector expression.
                yield span(children[0])
        if kind in ("BinaryConditionalOperator", "IndirectGotoStmt"):
            raise ValueError(f"Unsupported native decision: {kind}")
        if kind in ("IfStmt", "WhileStmt", "ForStmt", "DoStmt", "ConditionalOperator"):
            index = {"DoStmt": -1, "ForStmt": 2}.get(kind, 0)
            # Apple libc inserts fortify checks inside its own macros. LLVM
            # excludes system headers. Still visit all arguments below.
            spelling = node["range"]["begin"].get("spellingLoc", {}).get("file", "")
            if children[index] and ".sdk/usr/include/secure/" not in spelling:
                yield from conditions(children[index])
        for child in children:
            yield from decisions(child)

    def conditions(node):
        if node.get("opcode") in ("&&", "||"):
            for child in node["inner"]:
                yield from conditions(child)
        elif node["kind"] == "ParenExpr" and node["inner"][0].get("opcode") in ("&&", "||"):
            yield from conditions(node["inner"][0])
        else:
            yield span(node)

    bodies = {}
    # Clang omits repeated file names. Keep the originating build's path
    # independent of the directory into which CI downloads the artifact.
    filename = ""
    for decl in ast["inner"]:
        if "file" in decl.get("loc", {}):
            filename = os.path.normpath(decl["loc"]["file"])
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
    "m64-webui/code/src/Graphics/3dmath.h": "3dmaths",
    "m64-webui/code/src/libretro-common/include/retro_miscellaneous.h": "3dmaths",
    "m64-webui/code/src/mupen64plus-core/src/main/util.h": "config",
    "m64-webui/code/src/mupen64plus-core/src/dd/dd_controller.h": "netplay",
    "m64-webui/code/src/mupen64plus-core/src/r4300/mi_controller.h": "mi_controller",
}


def normalize(root: Path, out: Path, paths: list[str], variant: str) -> dict:
    records = {}
    cpu = variant.endswith("-interpreter")
    for target in (["interpreter"] if cpu else _targets(paths)):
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
                continue
            if path.endswith(".h") and not file["summary"]["lines"]["count"] and not file["branches"]:
                continue
            if path not in paths or path in records:
                raise ValueError(f"Unexpected native file or shared map: {path}")
            if any(expansion["branches"] for expansion in file["expansions"]):
                raise ValueError(f"Unmapped macro decision in {path}")
            source = (root / path).read_bytes()
            bodies = _ast_sites(ast, source, path)
            records[path] = _normalize_file(file, bodies, data, source)
    return records


def _normalize_file(file, bodies, data, source):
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
        for region in function["regions"]:
            # An expansion may refer back to a macro defined in the same
            # source. It appears in file segments, but not function totals.
            if (region[5] and function["filenames"][region[5]] == file["filename"]
                    and region[7] == 0 and region[0] == region[2]):
                expansions[region[0]] += region[4]
        if Counter(map(_span, function["branches"])) != conditions:
            raise ValueError(f"Unmapped native condition in {name}")
        for branch in function["branches"]:
            if branch[6:] != [0, 0, 4]:
                raise ValueError(f"Unsupported branch mapping in {name}")
            mapped[tuple(branch)] += 1
            for edge, hits in zip(("true", "false"), branch[4:6], strict=True):
                branches.append([*_span(branch), f"{name}:{edge}", hits])
    if bodies or mapped != Counter(map(tuple, file["branches"])):
        raise ValueError(f"Incomplete LLVM coverage map: {list(bodies)}")

    lines = list(_line_points(file["segments"], len(source.splitlines())))
    points = {"lines": lines, "functions": functions, "branches": branches}
    for metric, values in points.items():
        if metric == "lines" and expansions:
            # Keep the macro line in the report, including zero-hit macros.
            outside = {line: hits for line, hits in expansions.items()
                       if not any(start <= line <= end for start, _, end, *_ in functions)}
            if {p[0]: p[-1] for p in lines if p[0] in outside} != outside:
                raise ValueError("Inconsistent macro expansion counts")
            values = [p for p in values if p[0] not in outside]
        summary = file["summary"][metric]
        if metric == "functions":
            # LLVM groups functions spelled at the same macro definition.
            # Keep every named instantiation so a sibling cannot hide a miss.
            sites = {tuple(p[:4]) for p in values}
            hit = {tuple(p[:4]) for p in values if p[-1] > 0}
            if len(sites) != summary["count"] or len(hit) != summary["covered"]:
                raise ValueError("LLVM function sites do not reconcile")
            summary = file["summary"]["instantiations"]
        if (len(values) != summary["count"]
                or any(type(point[-1]) is not int or point[-1] < 0 for point in values)
                or sum(point[-1] > 0 for point in values) != summary["covered"]):
            raise ValueError(f"LLVM {metric} summary does not reconcile")
    if not lines:
        raise ValueError("Missing native line coverage")
    points["na"] = {} if branches else {"branches": "No decisions in Clang AST or LLVM mapping"}
    return points
