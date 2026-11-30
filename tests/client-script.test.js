const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createClientScriptFileCheck, isClientScriptSource } = require('../lib/client-script');
const { transformNetSuiteWrapperSource } = require('../lib/instrumentation-core');
const { createNetSuiteWrapperRollupPlugin } = require('../builders/rollup');
const { rewriteNetSuiteWrapperTscOutput } = require('../builders/tsc');
const {
    createNetSuiteWrapperWebpackEntries,
    createNetSuiteWrapperWebpackExternals,
    createNetSuiteWrapperWebpackPlugins,
} = require('../builders/webpack');

const CLIENT_HEADER = '/**\n * @NApiVersion 2.1\n * @NScriptType ClientScript\n */\n';
const USER_EVENT_HEADER = '/**\n * @NApiVersion 2.1\n * @NScriptType UserEventScript\n */\n';

function withTempDirectory(prefix, work) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    try {
        return work(tempRoot);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

function writeFiles(rootDir, filesByRelativePath) {
    for (const [relativePath, content] of Object.entries(filesByRelativePath)) {
        const filePath = path.join(rootDir, relativePath);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content);
    }
}

test('a client script is recognized by its header only, in any letter case', () => {
    assert.equal(isClientScriptSource(`${CLIENT_HEADER}define([], function () {});`), true);
    assert.equal(isClientScriptSource('/**\n * @NScriptType clientscript\n */\nexport const pageInit = () => 1;'), true);
    assert.equal(isClientScriptSource(`${USER_EVENT_HEADER}define([], function () {});`), false);
    assert.equal(isClientScriptSource('define([], function () { var note = "@NScriptType ClientScript"; });'), false);
    assert.equal(isClientScriptSource(''), false);
});

test('the file check reads client scripts from disk and treats ids that are not files as server code', () => {
    withTempDirectory('nsw-client-file-', (tempRoot) => {
        writeFiles(tempRoot, { 'client.js': `${CLIENT_HEADER}define([], function () {});`, 'server.js': `${USER_EVENT_HEADER}define([], function () {});` });
        const isClientScriptFile = createClientScriptFileCheck();

        assert.equal(isClientScriptFile(path.join(tempRoot, 'client.js')), true);
        assert.equal(isClientScriptFile(path.join(tempRoot, 'server.js')), false);
        assert.equal(isClientScriptFile(path.join(tempRoot, 'missing.js')), false);
        assert.equal(isClientScriptFile('\0virtual:netsuite-wrapper:auto-bootstrap'), false);
        assert.equal(isClientScriptFile(undefined), false);
    });
});

test('instrumentation leaves a client script alone, even under a default scope key', () => {
    const body = 'export function pageInit(context) { return context; }';
    const options = { resourcePath: '/project/src/script.ts', rootContext: '/project', defaultScopeKey: 'app:demo' };

    assert.equal(transformNetSuiteWrapperSource(`${CLIENT_HEADER}${body}`, options), null);
    assert.ok(transformNetSuiteWrapperSource(`${USER_EVENT_HEADER}${body}`, options), 'a server script with the same body is instrumented');
});

test('the tsc builder leaves client scripts and what they load untouched, and names modules server scripts share', (t) => {
    withTempDirectory('nsw-client-tsc-root-', (tempRoot) => {
        const srcDir = path.join(tempRoot, 'src');
        const outDir = path.join(tempRoot, 'out');
        const clientOutput = `${CLIENT_HEADER}define(["require", "exports", "N/record", "./shared", "./clientOnly"], function (require, exports, record, shared_1, clientOnly_1) { "use strict"; Object.defineProperty(exports, "__esModule", { value: true }); exports.pageInit = void 0; function pageInit() { return [record.Type, (0, shared_1.shared)(), (0, clientOnly_1.clientOnly)()]; } exports.pageInit = pageInit; });`;
        const sharedOutput = 'define(["require", "exports", "N/search"], function (require, exports, search) { "use strict"; Object.defineProperty(exports, "__esModule", { value: true }); exports.shared = void 0; function shared() { return search.Type; } exports.shared = shared; });';
        const clientOnlyOutput = 'define(["require", "exports"], function (require, exports) { "use strict"; Object.defineProperty(exports, "__esModule", { value: true }); exports.clientOnly = void 0; function clientOnly() { return 1; } exports.clientOnly = clientOnly; });';
        writeFiles(srcDir, {
            'server.ts': `${USER_EVENT_HEADER}import { shared } from "./shared";\nexport function beforeSubmit() { return shared(); }`,
            'client.ts': `${CLIENT_HEADER}import * as record from "N/record";\nimport { shared } from "./shared";\nimport { clientOnly } from "./clientOnly";\nexport function pageInit() { return [record.Type, shared(), clientOnly()]; }`,
            'shared.ts': 'import * as search from "N/search";\nexport function shared() { return search.Type; }',
            'clientOnly.ts': 'export function clientOnly() { return 1; }',
        });
        writeFiles(outDir, {
            'server.js': `${USER_EVENT_HEADER}define(["require", "exports", "./shared"], function (require, exports, shared_1) { "use strict"; Object.defineProperty(exports, "__esModule", { value: true }); exports.beforeSubmit = void 0; function beforeSubmit() { return (0, shared_1.shared)(); } exports.beforeSubmit = beforeSubmit; });`,
            'client.js': clientOutput,
            'shared.js': sharedOutput,
            'clientOnly.js': clientOnlyOutput,
        });
        const warn = t.mock.method(console, 'warn', () => {});

        rewriteNetSuiteWrapperTscOutput({
            outDir,
            rootDir: srcDir,
            wrapperSubdir: 'netsuite-wrapper',
            telemetryBootstrap: { integration: 'performance-tracker', scopeKey: 'app:demo' },
        });

        assert.equal(fs.readFileSync(path.join(outDir, 'client.js'), 'utf8'), clientOutput, 'the client script keeps N/record and gets no wrapper');
        assert.equal(fs.readFileSync(path.join(outDir, 'clientOnly.js'), 'utf8'), clientOnlyOutput);
        assert.equal(fs.readFileSync(path.join(outDir, 'shared.js'), 'utf8'), sharedOutput, 'a module the client script loads is one file for both, so it stays as tsc wrote it');

        const serverOutput = fs.readFileSync(path.join(outDir, 'server.js'), 'utf8');
        assert.match(serverOutput, /netsuite-wrapper\/bootstrap/, 'the server script is still tracked');

        assert.equal(warn.mock.callCount(), 1);
        const warning = warn.mock.calls[0].arguments[0];
        assert.match(warning, /shared\.js/);
        assert.doesNotMatch(warning, /clientOnly\.js/, 'a module only client scripts load is not worth a warning');
    });
});

test('without a rootDir, the tsc builder still skips client scripts and the modules only they load', (t) => {
    withTempDirectory('nsw-client-tsc-flat-', (tempRoot) => {
        const outDir = path.join(tempRoot, 'out');
        const clientOutput = `${CLIENT_HEADER}define(["require", "exports", "N/search", "./helper"], function (require, exports, search, helper_1) { "use strict"; Object.defineProperty(exports, "__esModule", { value: true }); exports.pageInit = void 0; function pageInit() { return (0, helper_1.helper)(search.Type); } exports.pageInit = pageInit; });`;
        const helperOutput = 'define(["require", "exports"], function (require, exports) { "use strict"; Object.defineProperty(exports, "__esModule", { value: true }); exports.helper = void 0; function helper(value) { return value; } exports.helper = helper; });';
        writeFiles(outDir, {
            'client.js': clientOutput,
            'helper.js': helperOutput,
            'server.js': `${USER_EVENT_HEADER}define(["require", "exports", "N/search"], function (require, exports, search) { "use strict"; Object.defineProperty(exports, "__esModule", { value: true }); exports.beforeSubmit = void 0; function beforeSubmit() { return search.Type; } exports.beforeSubmit = beforeSubmit; });`,
        });
        const warn = t.mock.method(console, 'warn', () => {});

        rewriteNetSuiteWrapperTscOutput({ outDir, wrapperSubdir: 'netsuite-wrapper', telemetryBootstrap: false, modules: ['search'] });

        assert.equal(fs.readFileSync(path.join(outDir, 'client.js'), 'utf8'), clientOutput);
        assert.equal(fs.readFileSync(path.join(outDir, 'helper.js'), 'utf8'), helperOutput);
        assert.match(fs.readFileSync(path.join(outDir, 'server.js'), 'utf8'), /"\.\/netsuite-wrapper\/search"/, 'the server script loads the wrapper in place of N/search');
        assert.equal(warn.mock.callCount(), 0);
    });
});

test('a webpack client script entry gets no bootstrap; server entries still do', () => {
    withTempDirectory('nsw-client-webpack-entries-', (tempRoot) => {
        writeFiles(tempRoot, { 'client.ts': `${CLIENT_HEADER}export const pageInit = () => 1;`, 'server.ts': `${USER_EVENT_HEADER}export const beforeSubmit = () => 1;` });
        const options = { telemetryBootstrap: false, bootstrapModules: ['bootstrap-a.js'] };

        const result = createNetSuiteWrapperWebpackEntries({
            client: './client.ts',
            clientDescriptor: { import: path.join(tempRoot, 'client.ts'), filename: 'client.js' },
            server: './server.ts',
        }, options, tempRoot);

        assert.deepEqual(result, {
            client: './client.ts',
            clientDescriptor: { import: path.join(tempRoot, 'client.ts'), filename: 'client.js' },
            server: ['bootstrap-a.js', './server.ts'],
        });
    });
});

test('webpack keeps a client script on NetSuite\'s own N/* module', () => {
    withTempDirectory('nsw-client-webpack-modules-', (tempRoot) => {
        const clientFile = path.join(tempRoot, 'client.ts');
        const serverFile = path.join(tempRoot, 'server.ts');
        writeFiles(tempRoot, {
            'client.ts': `${CLIENT_HEADER}import * as record from "N/record";`,
            'server.ts': `${USER_EVENT_HEADER}import * as record from "N/record";`,
            // A stand-in for webpack: the builder only constructs these two plugins.
            'node_modules/webpack/index.js': 'class NormalModuleReplacementPlugin { constructor(matcher, callback) { this.matcher = matcher; this.callback = callback; } }\nclass DefinePlugin { constructor(definitions) { this.definitions = definitions; } }\nmodule.exports = { NormalModuleReplacementPlugin, DefinePlugin };',
        });

        const externals = createNetSuiteWrapperWebpackExternals({ telemetryBootstrap: false, modules: ['record'] });
        const externalFor = (issuer) => {
            let outcome;
            externals({ context: tempRoot, request: 'N/record', contextInfo: { issuer } }, (...args) => { outcome = args; });
            return outcome;
        };
        assert.deepEqual(externalFor(clientFile), [null, 'amd N/record']);
        assert.deepEqual(externalFor(serverFile), [], 'a server script leaves N/record to the wrapper rewrite');

        const originalDirectory = process.cwd();
        let plugins;
        try {
            process.chdir(tempRoot);
            plugins = createNetSuiteWrapperWebpackPlugins({ telemetryBootstrap: false, modules: ['record'] });
        } finally {
            process.chdir(originalDirectory);
        }

        const recordReplacement = plugins.find((plugin) => plugin.matcher instanceof RegExp && plugin.matcher.test('N/record'));
        const clientResource = { request: 'N/record', context: tempRoot, contextInfo: { issuer: clientFile } };
        const serverResource = { request: 'N/record', context: tempRoot, contextInfo: { issuer: serverFile } };
        recordReplacement.callback(clientResource);
        recordReplacement.callback(serverResource);

        assert.equal(clientResource.request, 'N/record');
        assert.notEqual(serverResource.request, 'N/record', 'a server script is pointed at the wrapper');
    });
});

test('rollup keeps a client script on NetSuite\'s own N/* module and gives its entry no bootstrap', () => {
    withTempDirectory('nsw-client-rollup-', (tempRoot) => {
        const clientFile = path.join(tempRoot, 'client.ts');
        const serverFile = path.join(tempRoot, 'server.ts');
        const clientSource = `${CLIENT_HEADER}export const pageInit = () => 1;`;
        const serverSource = `${USER_EVENT_HEADER}export const beforeSubmit = () => 1;`;
        writeFiles(tempRoot, { 'client.ts': clientSource, 'server.ts': serverSource });
        const plugin = createNetSuiteWrapperRollupPlugin({ telemetryBootstrap: false, traceLog: true, instrumentation: false, modules: ['record'] });
        plugin.options({ input: [clientFile, serverFile] });

        assert.deepEqual(plugin.resolveId('N/record', clientFile), { id: 'N/record', external: true });
        assert.notDeepEqual(plugin.resolveId('N/record', serverFile), { id: 'N/record', external: true });

        assert.equal(plugin.transform(clientSource, clientFile), null);
        assert.match(plugin.transform(serverSource, serverFile).code, /trace-log-bootstrap/);
    });
});
