const fs = require('fs');
const path = require('path');
const {
    DEFAULT_PACKAGE_NAME,
    loadNetSuiteWrapperConfig,
    resolveDefaultScopeKey,
    resolveExporterSettings,
    resolveOverrideModules,
} = require('../lib/build-support');
const { isClientScriptSource } = require('../lib/client-script');
const { transformNetSuiteWrapperSource } = require('../lib/instrumentation-core');
const { listOverrideSpecifiers } = require('../lib/override-modules');

const DEFAULT_RUNTIME_DIR = path.join(__dirname, '..', 'amd-runtime');
const DEFAULT_WRAPPER_SUBDIR = 'netsuite-wrapper';
const AUTO_BOOTSTRAP_FILE_NAME = 'bootstrap.js';
const TRACE_LOG_BOOTSTRAP_FILE_NAME = 'trace-log-bootstrap.js';
const CHUNK_LOG_BOOTSTRAP_FILE_NAME = 'chunk-log-bootstrap.js';
const LOG_ATTRIBUTE_TAIL_BOOTSTRAP_FILE_NAME = 'log-attribute-tail-bootstrap.js';
const DEFAULT_INSTRUMENTATION_SOURCE = 'tsc-amd-auto';
const overrideModules = new Set(listOverrideSpecifiers(path.resolve(__dirname, '..')));

function ensureDirectory(dirPath) {
    fs.mkdirSync(dirPath, { recursive: true });
}

function normalizeSlashes(filePath) {
    return filePath.replace(/\\/g, '/');
}

function getAllFiles(rootDir, options = {}) {
    const results = [];

    if (!fs.existsSync(rootDir)) {
        return results;
    }

    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        const fullPath = path.join(rootDir, entry.name);
        if (entry.isDirectory()) {
            if (typeof options.shouldSkipDir === 'function' && options.shouldSkipDir(fullPath)) {
                continue;
            }

            results.push(...getAllFiles(fullPath, options));
        } else {
            results.push(fullPath);
        }
    }

    return results;
}

function shouldCopyFile(sourceFile, targetFile) {
    if (!fs.existsSync(targetFile)) {
        return true;
    }

    const sourceStat = fs.statSync(sourceFile);
    const targetStat = fs.statSync(targetFile);
    if (sourceStat.size !== targetStat.size) {
        return true;
    }

    return !fs.readFileSync(sourceFile).equals(fs.readFileSync(targetFile));
}

function copyDirectoryContents(sourceDir, targetDir) {
    for (const sourceFile of getAllFiles(sourceDir)) {
        const relativePath = path.relative(sourceDir, sourceFile);
        const targetFile = path.join(targetDir, relativePath);
        ensureDirectory(path.dirname(targetFile));

        if (shouldCopyFile(sourceFile, targetFile)) {
            fs.copyFileSync(sourceFile, targetFile);
        }
    }
}

function collectWrapperModules(runtimeDir) {
    const moduleMap = new Map();

    for (const filePath of getAllFiles(runtimeDir)) {
        if (!filePath.endsWith('.js')) {
            continue;
        }

        const relativePath = normalizeSlashes(path.relative(runtimeDir, filePath));
        const modulePath = relativePath.slice(0, -'.js'.length);
        const specifier = `N/${modulePath}`;
        if (overrideModules.has(specifier)) {
            moduleMap.set(specifier, filePath);
        }
    }

    return moduleMap;
}

function toModuleId(fromFile, targetFile) {
    const fromDir = path.dirname(fromFile);
    let relativePath = normalizeSlashes(path.relative(fromDir, targetFile));
    relativePath = relativePath.slice(0, -'.js'.length);

    if (!relativePath.startsWith('.')) {
        relativePath = `./${relativePath}`;
    }

    return relativePath;
}

function rewriteDefineDependencies(sourceText, resolveSpecifier) {
    return sourceText.replace(/define\(\s*\[(.*?)\](\s*,\s*function)/s, (fullMatch, dependenciesText, suffix) => {
        const rewrittenDependencies = dependenciesText.replace(/(['"])(N\/[^'"]+)\1/g, (match, quote, specifier) => {
            return `${quote}${resolveSpecifier(specifier)}${quote}`;
        });

        return `define([${rewrittenDependencies}]${suffix}`;
    });
}

function rewriteRequireCalls(sourceText, resolveSpecifier) {
    return sourceText.replace(/require\((['"])(N\/[^'"]+)\1\)/g, (match, quote, specifier) => {
        return `require(${quote}${resolveSpecifier(specifier)}${quote})`;
    });
}

// The relative module ids an AMD module loads: its define() dependencies and its require('./...') calls.
function listLocalAmdDependencies(moduleSource) {
    const specifiers = new Set();
    const defineMatch = moduleSource.match(/define\(\s*\[(.*?)\]/s);
    if (defineMatch) {
        for (const match of defineMatch[1].matchAll(/['"](\.[^'"]+)['"]/g)) {
            specifiers.add(match[1]);
        }
    }

    for (const match of moduleSource.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
        specifiers.add(match[1]);
    }

    return specifiers;
}

// Every output file the given scripts load, the scripts included, following relative AMD ids to files that exist.
function collectLoadedOutputFiles(scriptFiles, readOutputFile) {
    const loadedFiles = new Set();
    const queue = scriptFiles.map((scriptFile) => path.resolve(scriptFile));
    while (queue.length > 0) {
        const currentFile = queue.shift();
        if (loadedFiles.has(currentFile) || !fs.existsSync(currentFile)) {
            continue;
        }

        loadedFiles.add(currentFile);
        for (const specifier of listLocalAmdDependencies(readOutputFile(currentFile))) {
            queue.push(path.resolve(path.dirname(currentFile), `${specifier}.js`));
        }
    }

    return loadedFiles;
}

function hasNetSuiteScriptTypeHeader(source) {
    const leadingCommentMatch = source.match(/^\s*((?:\/\*[\s\S]*?\*\/\s*|\/\/[^\r\n]*\r?\n\s*)+)/);
    return Boolean(leadingCommentMatch && /@NScriptType\s+\S/.test(leadingCommentMatch[1]));
}

// Client scripts run in the browser, where the wrapper must not (lib/client-script.js says why). Drops every client
// script in the output, and every module one loads, from the files the rewrite touches, so they stay as tsc wrote
// them. A module server scripts load too is one file for both, so it is left alone as well, and the build says so.
function excludeClientScriptOutput(candidateFiles, outDir, normalizedWrapperOutputDir) {
    const outputSources = new Map();
    const readOutputFile = (filePath) => {
        if (!outputSources.has(filePath)) {
            outputSources.set(filePath, fs.readFileSync(filePath, 'utf8'));
        }

        return outputSources.get(filePath);
    };
    const outputScriptFiles = getAllFiles(outDir, {
        shouldSkipDir(dirPath) {
            return normalizeSlashes(dirPath) === normalizedWrapperOutputDir;
        },
    }).filter((filePath) => filePath.endsWith('.js')).map((filePath) => path.resolve(filePath));
    const clientScriptFiles = new Set(outputScriptFiles.filter((filePath) => isClientScriptSource(readOutputFile(filePath))));
    if (clientScriptFiles.size === 0) {
        return candidateFiles;
    }

    const clientLoadedFiles = collectLoadedOutputFiles(Array.from(clientScriptFiles), readOutputFile);
    const serverScriptFiles = outputScriptFiles.filter((filePath) => !clientScriptFiles.has(filePath) && hasNetSuiteScriptTypeHeader(readOutputFile(filePath)));
    const serverLoadedFiles = collectLoadedOutputFiles(serverScriptFiles, readOutputFile);
    const sharedModuleFiles = candidateFiles
        .map((filePath) => path.resolve(filePath))
        .filter((filePath) => clientLoadedFiles.has(filePath) && serverLoadedFiles.has(filePath));
    if (sharedModuleFiles.length > 0) {
        const sharedModuleNames = sharedModuleFiles.map((filePath) => normalizeSlashes(path.relative(outDir, filePath))).join(', ');
        console.warn(`netsuite-wrapper: a client script loads these modules, so they stay uninstrumented for the server scripts that load them too: ${sharedModuleNames}`);
    }

    return candidateFiles.filter((filePath) => !clientLoadedFiles.has(path.resolve(filePath)));
}

// Every N/* module a source loads through a synchronous require('N/...'), in the order each first appears.
function listRequiredNetSuiteModules(sourceText) {
    const specifiers = new Set();
    for (const match of sourceText.matchAll(/require\(\s*['"](N\/[^'"]+)['"]\s*\)/g)) {
        specifiers.add(match[1]);
    }

    return Array.from(specifiers);
}

// Adds side-effect bootstrap modules to a define() dependency array. AMD binds the dependency array
// to the factory parameters by position, so these must be appended AFTER the existing dependencies:
// prepending them (they have no matching factory parameter) would shift "require"/"exports" and every
// real import off by one.
function prependAmdDependencies(sourceText, dependencies) {
    if (dependencies.length === 0) {
        return sourceText;
    }

    return sourceText.replace(/define\(\s*\[(.*?)\](\s*,\s*function)/s, (fullMatch, dependenciesText, suffix) => {
        const existingDependencies = new Set(
            Array.from(dependenciesText.matchAll(/['"]([^'"]+)['"]/g), (match) => match[1]),
        );
        const missingDependencies = dependencies.filter((dependency) => !existingDependencies.has(dependency));
        if (missingDependencies.length === 0) {
            return fullMatch;
        }

        const appendedDependencies = missingDependencies.map((dependency) => JSON.stringify(dependency)).join(', ');
        const trimmedDependenciesText = dependenciesText.replace(/\s+$/, '');
        const newDependenciesText = trimmedDependenciesText.trim()
            ? `${trimmedDependenciesText}, ${appendedDependencies}`
            : appendedDependencies;
        return `define([${newDependenciesText}]${suffix}`;
    });
}

function mapSourceModuleToOutputFile(modulePath, outDir, rootDir) {
    const resolvedModulePath = path.resolve(modulePath);
    if (fs.existsSync(resolvedModulePath) && resolvedModulePath.startsWith(path.resolve(outDir))) {
        return resolvedModulePath;
    }

    if (!rootDir) {
        return '';
    }

    const resolvedRootDir = path.resolve(rootDir);
    const normalizedRootDir = normalizeSlashes(resolvedRootDir);
    const normalizedModulePath = normalizeSlashes(resolvedModulePath);
    if (normalizedModulePath !== normalizedRootDir && !normalizedModulePath.startsWith(`${normalizedRootDir}/`)) {
        return '';
    }

    const relativeSourcePath = path.relative(resolvedRootDir, resolvedModulePath);
    const outputFile = path.join(outDir, relativeSourcePath).replace(/\.[^.]+$/, '.js');
    return fs.existsSync(outputFile) ? outputFile : '';
}

function createAmdBootstrapSource(sinkModuleId, sinkExportName, scopeKey, exporterSettings = {}) {
    // The exporter modules sit next to this file in the copied wrapper runtime.
    const dependencies = ['./telemetry', sinkModuleId];
    const factoryParameters = ['telemetryModule', 'sinkModule'];
    const registrationLines = [];
    if (exporterSettings.recordExport !== false || exporterSettings.httpsExport) {
        dependencies.push('./telemetry-exporter');
        factoryParameters.push('telemetryExporterModule');
    }
    if (exporterSettings.recordExport !== false) {
        dependencies.push('./netsuite-record-exporter');
        factoryParameters.push('recordExporterModule');
        registrationLines.push('        telemetryExporterModule.registerTelemetryExporter(recordExporterModule.createNetSuiteRecordExporter());');
    }
    if (exporterSettings.httpsExport) {
        dependencies.push('./https-exporter');
        factoryParameters.push('httpsExporterModule');
        registrationLines.push(`        telemetryExporterModule.registerTelemetryExporter(httpsExporterModule.createHttpsExporter(${JSON.stringify(exporterSettings.httpsExport)}));`);
    }

    return [
        `define([${dependencies.map((dependency) => JSON.stringify(dependency)).join(', ')}], function (${factoryParameters.join(', ')}) {`,
        `    var sinkModuleName = ${JSON.stringify(sinkModuleId)};`,
        `    var sinkExport = ${JSON.stringify(sinkExportName)};`,
        `    var sinkOptions = ${JSON.stringify(scopeKey || '')} || undefined;`,
        '    var activeSink = null;',
        // A sink that cannot be created leaves the script untracked instead of retrying on every call.
        '    var passThroughSink = { runOperation: function (metadata, work) { return work(); } };',
        '    function getOrCreateSink() {',
        '        if (activeSink) {',
        '            return activeSink;',
        '        }',
        '        try {',
        ...registrationLines.map((line) => `    ${line}`),
        '            var createSink = sinkExport === "default" ? (sinkModule.default || sinkModule) : sinkModule[sinkExport];',
        '            if (typeof createSink !== "function") {',
        '                throw new Error("netsuite-wrapper bootstrap could not find sink export " + sinkExport + " in " + sinkModuleName);',
        '            }',
        '            activeSink = createSink(sinkOptions);',
        '        } catch (error) {',
        '            activeSink = passThroughSink;',
        '            throw error;',
        '        }',
        '        return activeSink;',
        '    }',
        '    telemetryModule.setWrapperTelemetrySink({',
        '        runOperation: function (metadata, work) {',
        '            return getOrCreateSink().runOperation(metadata, work);',
        '        }',
        '    });',
        '});',
    ].join('\n');
}

function createAmdTraceLogBootstrapSource() {
    return [
        `define([${JSON.stringify('./log')}], function (logModule) {`,
        '    logModule.setTraceLogEnabled(true);',
        '});',
    ].join('\n');
}

function createAmdChunkLogBootstrapSource(chunkLogging) {
    return [
        `define([${JSON.stringify('./log')}], function (logModule) {`,
        `    logModule.setChunkLogMode(${JSON.stringify(chunkLogging)});`,
        '});',
    ].join('\n');
}

function createAmdLogAttributeTailBootstrapSource() {
    return [
        `define([${JSON.stringify('./log')}], function (logModule) {`,
        '    logModule.setLogAttributeTailEnabled(false);',
        '});',
    ].join('\n');
}

function resolveBootstrapFiles(resolvedOptions, outDir, wrapperOutputDir, rootDir) {
    const bootstrapFiles = [];
    const defaultPerformanceTrackerModule = `${resolvedOptions.packageName || DEFAULT_PACKAGE_NAME}/performance-tracker`;

    if (resolvedOptions.traceLog) {
        const traceBootstrapFile = path.join(wrapperOutputDir, TRACE_LOG_BOOTSTRAP_FILE_NAME);
        fs.writeFileSync(traceBootstrapFile, createAmdTraceLogBootstrapSource(), 'utf8');
        bootstrapFiles.push(traceBootstrapFile);
    }

    if (resolvedOptions.chunkLogging !== 'group') {
        const chunkBootstrapFile = path.join(wrapperOutputDir, CHUNK_LOG_BOOTSTRAP_FILE_NAME);
        fs.writeFileSync(chunkBootstrapFile, createAmdChunkLogBootstrapSource(resolvedOptions.chunkLogging), 'utf8');
        bootstrapFiles.push(chunkBootstrapFile);
    }

    if (resolvedOptions.logAttributeTail === false) {
        const logAttributeTailBootstrapFile = path.join(wrapperOutputDir, LOG_ATTRIBUTE_TAIL_BOOTSTRAP_FILE_NAME);
        fs.writeFileSync(logAttributeTailBootstrapFile, createAmdLogAttributeTailBootstrapSource(), 'utf8');
        bootstrapFiles.push(logAttributeTailBootstrapFile);
    }

    if (resolvedOptions.telemetryBootstrap) {
        const bootstrapFile = path.join(wrapperOutputDir, AUTO_BOOTSTRAP_FILE_NAME);
        let sinkModuleId = './performance-tracker';

        if (resolvedOptions.telemetryBootstrap.sinkModule !== defaultPerformanceTrackerModule) {
            const emittedSinkFile = mapSourceModuleToOutputFile(resolvedOptions.telemetryBootstrap.sinkModule, outDir, rootDir);
            if (!emittedSinkFile) {
                throw new Error(
                    'Unable to map telemetryBootstrap.sinkModule into the tsc output. Provide a rootDir that matches the emitted build or disable telemetryBootstrap for the plain tsc integration.'
                );
            }

            sinkModuleId = toModuleId(bootstrapFile, emittedSinkFile);
        }

        fs.writeFileSync(bootstrapFile, createAmdBootstrapSource(
            sinkModuleId,
            resolvedOptions.telemetryBootstrap.sinkExport,
            resolvedOptions.telemetryBootstrap.scopeKey,
            resolveExporterSettings(resolvedOptions.telemetryBootstrap) || {},
        ), 'utf8');
        bootstrapFiles.push(bootstrapFile);
    }

    for (const modulePath of resolvedOptions.bootstrapModules || []) {
        const emittedBootstrapFile = mapSourceModuleToOutputFile(modulePath, outDir, rootDir);
        if (!emittedBootstrapFile) {
            throw new Error(
                `Unable to map bootstrap module into the tsc output: ${modulePath}. Provide a rootDir that matches the emitted build.`
            );
        }

        bootstrapFiles.push(emittedBootstrapFile);
    }

    return bootstrapFiles;
}

function resolveTscInstrumentationOptions(options = {}) {
    if (options.instrumentation === false) {
        return { enabled: false };
    }

    if (options.instrumentation && typeof options.instrumentation === 'object') {
        return {
            enabled: options.instrumentation.enabled !== false,
            instrumentationSource: typeof options.instrumentation.instrumentationSource === 'string' && options.instrumentation.instrumentationSource
                ? options.instrumentation.instrumentationSource
                : DEFAULT_INSTRUMENTATION_SOURCE,
        };
    }

    return {
        enabled: true,
        instrumentationSource: DEFAULT_INSTRUMENTATION_SOURCE,
    };
}

function rewriteNetSuiteWrapperTscOutput(options = {}) {
    const outDir = options.outDir ? path.resolve(process.cwd(), options.outDir) : '';
    if (!outDir) {
        throw new Error('Missing required option: outDir');
    }

    const runtimeDir = options.runtimeDir
        ? path.resolve(process.cwd(), options.runtimeDir)
        : DEFAULT_RUNTIME_DIR;
    const wrapperSubdir = options.wrapperSubdir || DEFAULT_WRAPPER_SUBDIR;
    const wrapperOutputDir = path.join(outDir, wrapperSubdir);
    const rootDir = options.rootDir ? path.resolve(process.cwd(), options.rootDir) : undefined;
    const resolvedOptions = loadNetSuiteWrapperConfig(options);
    const defaultScopeKey = resolveDefaultScopeKey(options);

    if (!fs.existsSync(outDir)) {
        throw new Error(`Output directory does not exist: ${outDir}`);
    }

    if (!fs.existsSync(runtimeDir)) {
        throw new Error(`AMD runtime directory does not exist: ${runtimeDir}. Run \"npm run build:amd-runtime\" first.`);
    }

    ensureDirectory(wrapperOutputDir);
    copyDirectoryContents(runtimeDir, wrapperOutputDir);

    const bootstrapFiles = resolveBootstrapFiles(resolvedOptions, outDir, wrapperOutputDir, rootDir);
    const instrumentationOptions = resolveTscInstrumentationOptions(options);
    const wrapperModules = collectWrapperModules(wrapperOutputDir);
    // Every wrapper module is prepared below, but application code is only pointed at the swapped ones.
    const swappedSpecifiers = new Set(resolveOverrideModules(resolvedOptions).map((moduleName) => `N/${moduleName}`));

    // The runtime reaches NetSuite modules through synchronous require('N/...') calls, which only resolve
    // once that module is loaded in the script. Nothing else guarantees it: consuming scripts load a
    // wrapper in place of N/<module>, and the tracker's own files (performance-tracker, function-context,
    // the exporters, fail-open) use N/runtime, N/record, N/cache, N/format, N/search, N/log and N/https,
    // which the script may never import itself. Left undeclared, each call throws "Module name ... has
    // not been loaded yet for context" in any script that happens not to load that module. So:
    // (1) every runtime file declares each N/* module it requires as an AMD dependency, and
    // (2) each swapped wrapper also loads the lazy-module helper and forwards every member of its real
    // module it does not instrument, so unwrapped methods (e.g. query.runSuiteQLPaged) are not silently
    // undefined.
    const wrapperSpecifiersByFile = new Map(Array.from(wrapperModules, ([specifier, filePath]) => [filePath, specifier]));
    for (const runtimeFile of getAllFiles(wrapperOutputDir).filter((filePath) => filePath.endsWith('.js'))) {
        const runtimeFileSource = fs.readFileSync(runtimeFile, 'utf8');
        const requiredSpecifiers = listRequiredNetSuiteModules(runtimeFileSource);
        if (requiredSpecifiers.length === 0) {
            continue;
        }

        const wrappedSpecifier = wrapperSpecifiersByFile.get(runtimeFile);
        const forwardsWrappedModule = Boolean(wrappedSpecifier) && requiredSpecifiers.includes(wrappedSpecifier);
        const declaredDependencies = forwardsWrappedModule
            ? [wrappedSpecifier, ...requiredSpecifiers.filter((specifier) => specifier !== wrappedSpecifier), './lazy-module']
            : requiredSpecifiers;

        let updatedRuntimeFileSource = prependAmdDependencies(runtimeFileSource, declaredDependencies);
        if (forwardsWrappedModule && !updatedRuntimeFileSource.includes('forwardModuleExports')) {
            const forwardCall = `\n    require('./lazy-module').forwardModuleExports(exports, function () { return require('${wrappedSpecifier}'); });\n`;
            const factoryCloseIndex = updatedRuntimeFileSource.lastIndexOf('});');
            if (factoryCloseIndex !== -1) {
                updatedRuntimeFileSource = `${updatedRuntimeFileSource.slice(0, factoryCloseIndex)}${forwardCall}${updatedRuntimeFileSource.slice(factoryCloseIndex)}`;
            }
        }

        if (updatedRuntimeFileSource !== runtimeFileSource) {
            fs.writeFileSync(runtimeFile, updatedRuntimeFileSource, 'utf8');
        }
    }

    const functionContextModuleFile = instrumentationOptions.enabled
        ? path.join(wrapperOutputDir, 'function-context.js')
        : '';
    const trackedScriptEntryModuleFile = instrumentationOptions.enabled
        ? path.join(wrapperOutputDir, 'performance-tracker.js')
        : '';
    const normalizedWrapperOutputDir = normalizeSlashes(wrapperOutputDir);
    const sourceExtensions = ['.ts', '.tsx', '.mts', '.cts'];
    const rootOutputFileSet = new Set();
    let filteredOutputFiles;
    if (rootDir) {
        // Scope instrumentation to the files tsc actually emitted from sources under rootDir, then
        // narrow further to the modules reachable from "root" scripts (those carrying a @pftr:scopeKey
        // marker). A single configured script therefore instruments only itself and the modules it
        // imports transitively, and leaves every unrelated emitted module untouched. Vendored,
        // non-AMD files outside the emitted set are never visited, so they cannot abort the rewrite.
        const resolvedRootDir = path.resolve(rootDir);
        const emittedOutputFiles = [];

        // A root is a script whose header names a scope key, or, when the config supplies a default
        // scope key, any script the header marks with @NScriptType. A client script is never one.
        const hasScopeKeyMarker = (sourceCode) => {
            if (isClientScriptSource(sourceCode)) {
                return false;
            }

            const leadingCommentMatch = sourceCode.match(/^\s*((?:\/\*[\s\S]*?\*\/\s*|\/\/[^\r\n]*\r?\n\s*)+)/);
            const leadingComment = leadingCommentMatch ? leadingCommentMatch[1] : '';
            return /@pftr:scopeKey\s+\S/.test(leadingComment)
                || Boolean(defaultScopeKey && /@NScriptType\s+\S/.test(leadingComment));
        };

        for (const sourceFile of getAllFiles(resolvedRootDir)) {
            const lowerSourceFile = sourceFile.toLowerCase();
            if (/\.d\.ts$/i.test(sourceFile) || !sourceExtensions.some((extension) => lowerSourceFile.endsWith(extension))) {
                continue;
            }

            const relativeSourcePath = path.relative(resolvedRootDir, sourceFile);
            const candidateOutputFile = path.join(outDir, relativeSourcePath).replace(/\.[^.]+$/, '.js');
            if (!fs.existsSync(candidateOutputFile)) {
                continue;
            }

            emittedOutputFiles.push(candidateOutputFile);
            if (hasScopeKeyMarker(fs.readFileSync(sourceFile, 'utf8'))) {
                rootOutputFileSet.add(path.resolve(candidateOutputFile));
            }
        }

        if (rootOutputFileSet.size === 0) {
            // No emitted script declared a scopeKey, so instrument every emitted module.
            filteredOutputFiles = emittedOutputFiles;
        } else {
            const emittedOutputSet = new Set(emittedOutputFiles.map((filePath) => path.resolve(filePath)));
            const visited = new Set();
            const queue = [];
            for (const resolvedRootFile of rootOutputFileSet) {
                if (!visited.has(resolvedRootFile)) {
                    visited.add(resolvedRootFile);
                    queue.push(resolvedRootFile);
                }
            }

            while (queue.length > 0) {
                const currentFile = queue.shift();
                let moduleSource;
                try {
                    moduleSource = fs.readFileSync(currentFile, 'utf8');
                } catch (error) {
                    continue;
                }

                const currentDir = path.dirname(currentFile);
                for (const specifier of listLocalAmdDependencies(moduleSource)) {
                    const dependencyFile = path.resolve(currentDir, `${specifier}.js`);
                    if (visited.has(dependencyFile) || !emittedOutputSet.has(dependencyFile)) {
                        continue;
                    }

                    visited.add(dependencyFile);
                    queue.push(dependencyFile);
                }
            }

            filteredOutputFiles = Array.from(visited);
        }
    } else {
        filteredOutputFiles = getAllFiles(outDir, {
            shouldSkipDir(dirPath) {
                return normalizeSlashes(dirPath) === normalizedWrapperOutputDir;
            },
        }).filter((filePath) => filePath.endsWith('.js'));
    }

    filteredOutputFiles = excludeClientScriptOutput(filteredOutputFiles, outDir, normalizedWrapperOutputDir);

    for (const outputFile of filteredOutputFiles) {
        const sourceText = fs.readFileSync(outputFile, 'utf8');
        const instrumentedResult = instrumentationOptions.enabled
            ? transformNetSuiteWrapperSource(sourceText, {
                resourcePath: outputFile,
                rootContext: outDir,
                functionContextModule: toModuleId(outputFile, functionContextModuleFile),
                trackedScriptEntryModule: toModuleId(outputFile, trackedScriptEntryModuleFile),
                instrumentationSource: instrumentationOptions.instrumentationSource,
                moduleFormat: 'amd',
                defaultScopeKey,
            })
            : null;
        const transformedSourceText = instrumentedResult ? instrumentedResult.code : sourceText;
        const resolveSpecifier = (specifier) => {
            const targetFile = swappedSpecifiers.has(specifier) ? wrapperModules.get(specifier) : undefined;
            if (!targetFile) {
                return specifier;
            }

            return toModuleId(outputFile, targetFile);
        };

        // Only attach the side-effect bootstrap to root entry scripts and to modules that actually had
        // functions wrapped. A leaf/constants module with nothing instrumented has no telemetry to set
        // up, so it is left without the dependency (and therefore untouched).
        const attachBootstrap = rootOutputFileSet.has(path.resolve(outputFile)) || Boolean(instrumentedResult);
        const rewrittenText = prependAmdDependencies(
            rewriteRequireCalls(rewriteDefineDependencies(transformedSourceText, resolveSpecifier), resolveSpecifier),
            attachBootstrap ? bootstrapFiles.map((bootstrapFile) => toModuleId(outputFile, bootstrapFile)) : [],
        );

        if (rewrittenText !== sourceText) {
            fs.writeFileSync(outputFile, rewrittenText, 'utf8');
        }
    }
}

module.exports = {
    rewriteNetSuiteWrapperTscOutput,
};