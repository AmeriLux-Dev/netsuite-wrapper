const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { rewriteNetSuiteWrapperTscOutput } = require('../builders/tsc');

function readDefineDependencies(sourceText) {
    const defineMatch = sourceText.match(/define\(\s*\[(.*?)\]/s);
    return defineMatch ? Array.from(defineMatch[1].matchAll(/['"]([^'"]+)['"]/g), (match) => match[1]) : [];
}

function readRequiredNetSuiteModules(sourceText) {
    return Array.from(new Set(Array.from(sourceText.matchAll(/require\(\s*['"](N\/[^'"]+)['"]\s*\)/g), (match) => match[1])));
}

// Rewrites a one-script tsc output with the package's real AMD runtime and returns the copied runtime's folder.
function rewriteWithPackageRuntime(tempRoot) {
    const outDir = path.join(tempRoot, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(
        path.join(outDir, 'script.js'),
        '/**\n * @NScriptType UserEventScript\n */\ndefine(["require", "exports", "N/search"], function (require, exports, search) { "use strict"; Object.defineProperty(exports, "__esModule", { value: true }); exports.beforeSubmit = void 0; function beforeSubmit() { return search.create({ type: "customer" }); } exports.beforeSubmit = beforeSubmit; });',
    );

    rewriteNetSuiteWrapperTscOutput({ outDir, wrapperSubdir: 'netsuite-wrapper' });
    return path.join(outDir, 'netsuite-wrapper');
}

test('every N/* module a copied runtime file requires is declared as one of its AMD dependencies', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nsw-tsc-runtime-dependencies-'));

    try {
        const wrapperOutputDir = rewriteWithPackageRuntime(tempRoot);
        const runtimeFiles = fs.readdirSync(wrapperOutputDir).filter((fileName) => fileName.endsWith('.js'));
        assert.ok(runtimeFiles.length > 0, 'the runtime should have been copied');

        for (const fileName of runtimeFiles) {
            const sourceText = fs.readFileSync(path.join(wrapperOutputDir, fileName), 'utf8');
            const declaredDependencies = readDefineDependencies(sourceText);
            for (const specifier of readRequiredNetSuiteModules(sourceText)) {
                assert.ok(
                    declaredDependencies.includes(specifier),
                    `${fileName} requires ${specifier} but does not declare it: [${declaredDependencies.join(', ')}]`,
                );
            }
        }
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('the tracker files declare the NetSuite modules they reach for, not only the wrapper named after one', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nsw-tsc-runtime-dependencies-'));

    try {
        const wrapperOutputDir = rewriteWithPackageRuntime(tempRoot);
        const readDependencies = (fileName) => readDefineDependencies(fs.readFileSync(path.join(wrapperOutputDir, fileName), 'utf8'));

        for (const specifier of ['N/runtime', 'N/cache', 'N/format', 'N/search', 'N/log']) {
            assert.ok(readDependencies('performance-tracker.js').includes(specifier), `performance-tracker.js should declare ${specifier}`);
        }
        assert.ok(readDependencies('function-context.js').includes('N/runtime'));
        assert.ok(readDependencies('netsuite-record-exporter.js').includes('N/record'));
        assert.ok(readDependencies('fail-open.js').includes('N/log'));

        // A file with no NetSuite module of its own is left as the runtime shipped it.
        const packageTelemetrySource = fs.readFileSync(path.join(__dirname, '..', 'amd-runtime', 'telemetry.js'), 'utf8');
        assert.equal(fs.readFileSync(path.join(wrapperOutputDir, 'telemetry.js'), 'utf8'), packageTelemetrySource);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('a swapped wrapper still loads its own module first, the lazy-module helper, and forwards unwrapped members', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nsw-tsc-runtime-dependencies-'));

    try {
        const wrapperOutputDir = rewriteWithPackageRuntime(tempRoot);
        const runtimeSource = fs.readFileSync(path.join(wrapperOutputDir, 'runtime.js'), 'utf8');
        const runtimeDependencies = readDefineDependencies(runtimeSource);
        assert.ok(runtimeDependencies.includes('N/runtime'));
        assert.ok(runtimeDependencies.includes('./lazy-module'));
        assert.match(runtimeSource, /forwardModuleExports/);

        // log.js wraps N/log and also reads N/runtime: N/log comes first among the added dependencies.
        const logDependencies = readDefineDependencies(fs.readFileSync(path.join(wrapperOutputDir, 'log.js'), 'utf8'));
        assert.ok(logDependencies.indexOf('N/log') < logDependencies.indexOf('N/runtime'), `[${logDependencies.join(', ')}]`);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('rewriting the same output twice declares each dependency once', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nsw-tsc-runtime-dependencies-'));

    try {
        const wrapperOutputDir = rewriteWithPackageRuntime(tempRoot);
        rewriteNetSuiteWrapperTscOutput({ outDir: path.join(tempRoot, 'out'), wrapperSubdir: 'netsuite-wrapper' });

        const trackerDependencies = readDefineDependencies(fs.readFileSync(path.join(wrapperOutputDir, 'performance-tracker.js'), 'utf8'));
        assert.equal(new Set(trackerDependencies).size, trackerDependencies.length, `[${trackerDependencies.join(', ')}]`);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
