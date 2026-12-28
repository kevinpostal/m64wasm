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


SOURCE = "m64-webui/code/src/mupen64plus-core/src/si/mempak.c"


def _tool(name):
    command = shutil.which(name + "-18") or name
    version = subprocess.check_output([command, "--version"], text=True)
    if "version 18." not in version:
        raise ValueError(f"{name} 18 required, found {version.splitlines()[0]}")
    return command


def collect(root: Path, out: Path, paths: list[str]):
    if SOURCE not in paths:
        raise ValueError(f"Native inventory does not include {SOURCE}")
    clang, profdata, cov = map(_tool, ("clang", "llvm-profdata", "llvm-cov"))
    with tempfile.TemporaryDirectory(prefix="m64-native-") as scratch:
        build = Path(scratch)
        subprocess.run(["cmake", "-G", "Ninja", "-S", root / "m64-webui/test/native",
                        "-B", build, f"-DCMAKE_C_COMPILER={clang}"], check=True)
        subprocess.run(["cmake", "--build", build], check=True)

        # Reuse the target's actual preprocessor flags, including SDK and defines.
        commands = json.loads((build / "compile_commands.json").read_bytes())
        unit, = (c for c in commands if Path(c["file"]) == root / SOURCE)
        args = shlex.split(unit["command"])
        output = args.index("-o")
        del args[output:output + 2]
        args.remove("-c")
        with (out / "mempak.ast.json").open("wb") as ast:
            subprocess.run([*args, "-fsyntax-only", "-Xclang", "-ast-dump=json"],
                           cwd=unit["directory"], stdout=ast, check=True)

        env = {**os.environ, "LLVM_PROFILE_FILE": str(build / "mempak_test-%p.profraw")}
        subprocess.run(["ctest", "--test-dir", build, "--output-on-failure", "--no-tests=error"],
                       env=env, check=True)
        profile, = build.glob("mempak_test-*.profraw")
        merged = out / "mempak.profdata"
        subprocess.run([profdata, "merge", "-sparse", profile, "-o", merged], check=True)
        with (out / "llvm.json").open("wb") as report:
            subprocess.run([cov, "export", build / "mempak_test", f"-instr-profile={merged}"],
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


def _ast_sites(ast, source):
    # Clang AST offsets and LLVM columns are both measured in source bytes.
    starts = [0]
    starts.extend(i + 1 for i, byte in enumerate(source) if byte == 10)

    def coordinate(offset):
        line = bisect_right(starts, offset)
        return line, offset - starts[line - 1]

    def span(node):
        begin = node["range"]["begin"]
        end = node["range"]["end"]
        return (*coordinate(begin["offset"]), *coordinate(end["offset"] + end["tokLen"]))

    def decisions(node):
        kind = node.get("kind")
        children = node.get("inner", [])
        if kind in ("SwitchStmt", "BinaryConditionalOperator", "IndirectGotoStmt"):
            raise ValueError(f"Unsupported native decision: {kind}")
        if kind in ("IfStmt", "WhileStmt", "ForStmt", "DoStmt", "ConditionalOperator"):
            index = {"DoStmt": -1, "ForStmt": 2}.get(kind, 0)
            if children[index]:
                yield from conditions(children[index])
        for child in children:
            yield from decisions(child)

    def conditions(node):
        if node.get("opcode") in ("&&", "||"):
            for child in node["inner"]:
                yield from conditions(child)
        elif node["kind"] == "ParenExpr":
            yield from conditions(node["inner"][0])
        else:
            yield span(node)

    bodies = {}
    for decl in ast["inner"]:
        if decl["kind"] != "FunctionDecl" or "includedFrom" in decl["loc"]:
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


def normalize(root: Path, out: Path, paths: list[str]) -> dict:
    report = json.loads((out / "llvm.json").read_bytes())
    if report["type"] != "llvm.coverage.json.export" or report["version"] != "2.0.1":
        raise ValueError("Unsupported LLVM coverage export")
    data, = report["data"]
    file, = data["files"]
    if SOURCE not in paths or file["filename"] != "/source/" + SOURCE or file["expansions"]:
        raise ValueError("Unexpected native file or unmapped expansion")

    source = (root / SOURCE).read_bytes()
    ast = json.loads((out / "mempak.ast.json").read_bytes())
    bodies = _ast_sites(ast, source)
    functions = []
    branches = []
    mapped = Counter()
    for function in data["functions"]:
        name = function["name"]
        body = function["regions"][0]
        expected, conditions = bodies.pop(name.rsplit(":", 1)[-1])
        if (function["filenames"] != [file["filename"]] or _span(body) != expected
                or body[4] != function["count"] or body[5:] != [0, 0, 0]):
            raise ValueError(f"Unmapped native body: {name}")
        functions.append([*expected, name, function["count"]])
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
        summary = file["summary"][metric]
        if (len(values) != summary["count"]
                or any(type(point[-1]) is not int or point[-1] < 0 for point in values)
                or sum(point[-1] > 0 for point in values) != summary["covered"]):
            raise ValueError(f"LLVM {metric} summary does not reconcile")
    if not lines:
        raise ValueError("Missing native line coverage")
    points["na"] = {} if branches else {"branches": "No decisions in Clang AST or LLVM mapping"}
    return {SOURCE: points}
