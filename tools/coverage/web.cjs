'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { transformSync, types: t } = require('@babel/core');
const { TraceMap, eachMapping } = require('@jridgewell/trace-mapping');
const { programVisitor } = require('istanbul-lib-instrument');
const { createCoverageMap } = require('istanbul-lib-coverage');

// Istanbul normally only counts evaluation of each operand, not the decision
// to skip the RHS. Expose that decision as a conditional, preserving the
// original value (including non-booleans) and evaluating the LHS just once.
function exposeDecisions(program) {
    program.traverse({
        ArrowFunctionExpression({ node }) {
            // scope.push would otherwise create an unlocated implicit return.
            if (t.isBlockStatement(node.body)) return;
            const ret = t.returnStatement(node.body);
            ret.loc = node.body.loc;
            node.body = t.blockStatement([ret]);
            node.body.loc = ret.loc;
        },
        AssignmentPattern(p) {
            // Istanbul's default-arg only counts evaluating the initializer.
            // For a trailing simple default, expose the supplied-value edge
            // too, retaining non-simple parameters and Function.length.
            const fn = p.parent;
            const { left, right, loc } = p.node;
            assert(t.isFunction(fn) && fn.params.at(-1) === p.node && t.isIdentifier(left),
                'Unsupported default or destructuring pattern');
            const undef = () => t.unaryExpression('void', t.numericLiteral(0));
            const supplied = t.cloneNode(left);
            const init = t.conditionalExpression(
                t.binaryExpression('===', t.cloneNode(left), undef()), right, supplied);
            init.loc = loc;
            fn.body.body.unshift(t.expressionStatement(t.assignmentExpression('=', t.cloneNode(left), init)));
            p.node.right = undef();
            p.node.loc = null; // The new synthetic undefined default has no source site.
        },
        LogicalExpression: {
            exit(p) {
                const { left, right, operator, loc } = p.node;
                const value = p.scope.generateUidIdentifier('operand');
                p.scope.push({ id: value });
                const assign = t.assignmentExpression('=', t.cloneNode(value), left);
                const saved = t.cloneNode(value);
                saved.loc = left.loc;
                let test = assign;
                if (operator === '??') {
                    test = t.logicalExpression('||',
                        t.binaryExpression('===', assign, t.nullLiteral()),
                        t.binaryExpression('===', t.cloneNode(value), t.unaryExpression('void', t.numericLiteral(0))));
                }
                const result = operator === '||' ? t.conditionalExpression(test, saved, right)
                    : t.conditionalExpression(test, right, saved);
                result.loc = loc;
                p.replaceWith(result);
                p.skip();
            }
        },
        'ForStatement|WhileStatement|DoWhileStatement'({ node }) {
            // `while (true)` has the same unconditional back edge as
            // `for (;;)`. Its exits are the decisions inside the body.
            // Do not synthesize a `true ? true : false` decision.
            if (!node.test || t.isBooleanLiteral(node.test)) return;
            const { test } = node;
            node.test = t.conditionalExpression(test, t.booleanLiteral(true), t.booleanLiteral(false));
            node.test.loc = node.test.consequent.loc = node.test.alternate.loc = test.loc;
        },
        // Convert TS's import = require form to the corresponding runtime
        // declaration so that the actual module loads have statement counters.
        TSImportEqualsDeclaration(p) {
            const { id, moduleReference, loc } = p.node;
            assert(t.isTSExternalModuleReference(moduleReference));
            const call = t.callExpression(t.identifier('require'), [moduleReference.expression]);
            call.loc = loc;
            const decl = t.variableDeclarator(id, call);
            decl.loc = loc;
            p.replaceWith(t.variableDeclaration('const', [decl]));
        }
    });
}

function instrument({ key, text, line = 1, column = 0, handler }) {
    const ts = key.endsWith('.ts');
    let coverage;
    const result = transformSync(text, {
        configFile: false, babelrc: false, compact: true, comments: false,
        sourceType: ts ? 'module' : 'script',
        parserOpts: {
            startLine: line, startColumn: column, allowReturnOutsideFunction: !!handler,
            plugins: ts ? ['typescript'] : []
        },
        plugins: [() => ({ visitor: {
            Program(program, state) {
                assert(!state.file.ast.comments.some(c => /istanbul\s+ignore/.test(c.value)),
                    `Coverage suppression in ${key}`);
                exposeDecisions(program);
                const visitor = programVisitor(t, key);
                visitor.enter(program);
                coverage = visitor.exit(program).fileCoverage;
            }
        } })]
    });
    return { code: result.code, coverage };
}

function collect(out, sources, tests) {
    const { parts, transpile } = require('./web-loader.cjs');
    const seed = {};
    const digests = {};
    for (const file of sources) {
        const source = fs.readFileSync(file, 'utf8');
        digests[file] = createHash('sha256').update(source).digest('hex');
        for (const part of parts(file, source)) {
            assert(!Object.hasOwn(seed, part.key));
            seed[part.key] = instrument(part).coverage;
        }
        if (file.endsWith('.ts')) {
            // The checked-in map is stale. Verify the emitted JS byte for
            // byte and every original coverage site against a fresh map.
            const result = transpile(file, source);
            assert.equal(result.outputText, fs.readFileSync(file.replace(/\.ts$/, '.js'), 'utf8'));
            const lines = new Set();
            eachMapping(new TraceMap(result.sourceMapText), m => lines.add(m.originalLine));
            const { statementMap, fnMap, branchMap } = seed[file];
            for (const table of [statementMap, fnMap, branchMap]) {
                for (const entry of Object.values(table)) {
                    const { line } = (entry.decl || entry.loc || entry).start;
                    assert(lines.has(line), `Unmapped TypeScript: ${file}:${line}`);
                }
            }
            fs.writeFileSync(path.join(out, 'app.js.map'), result.sourceMapText);
        }
    }
    fs.writeFileSync(path.join(out, 'seed.json'), JSON.stringify({ digests, seed }));
    execFileSync(process.execPath, [
        '--require', path.join(__dirname, 'web-preload.cjs'), '--test',
        '--test-skip-pattern=^(?:two serverless transports exchange a ROM and room protocol peer-to-peer|direct host migration elects the same lowest peer ID)$',
        ...tests
    ], {
        stdio: 'inherit',
        env: { ...process.env, M64_WEB_OUT: out, M64_WEB_SOURCES: JSON.stringify(sources),
            NODE_PATH: path.join(__dirname, 'node_modules') }
    });
    const map = createCoverageMap(seed);
    for (const test of tests) {
        const worker = JSON.parse(fs.readFileSync(path.join(out, `${test.replaceAll('/', '-')}.json`)));
        map.merge(worker);
    }
    fs.writeFileSync(path.join(out, 'istanbul.json'), JSON.stringify(map));
}

if (require.main === module) {
    const { sources, tests } = JSON.parse(fs.readFileSync(0, 'utf8'));
    collect(process.argv[2], sources, tests);
}
module.exports = { instrument };
