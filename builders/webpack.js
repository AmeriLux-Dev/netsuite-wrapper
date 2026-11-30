const path = require('path');
const {
    DEFAULT_OVERRIDE_MODULES,
    DEFAULT_PACKAGE_NAME,
    createOverrideRequestSet,
    createWrapperModuleRequest,
    isWrapperContext,
    loadNetSuiteWrapperConfig,
    prependUniqueModules,
    resolveDefaultScopeKey,
    resolveExporterSettings,
    resolveOverrideModules,
} = require('../lib/build-support');
const { createClientScriptFileCheck } = require('../lib/client-script');

const DEFAULT_INSTRUMENTATION_SOURCE = 'webpack-babel-auto';
const FUNCTION_CONTEXT_MODULE_PATH = path.join(__dirname, '..', 'dist', 'function-context.js');
const TRACKED_SCRIPT_ENTRY_MODULE_PATH = path.join(__dirname, '..', 'dist', 'performance-tracker.js');

function loadWebpack() {
    return require(require.resolve('webpack', {
        paths: [process.cwd(), __dirname],
    }));
}

const INTERNAL_BOOTSTRAP_MODULE = path.join(__dirname, '..', 'lib', 'webpack-bootstrap.js');
const INTERNAL_TRACE_LOG_BOOTSTRAP_MODULE = path.join(__dirname, '..', 'lib', 'trace-log-bootstrap.js');
const INTERNAL_CHUNK_LOG_BOOTSTRAP_MODULES = {
    silent: path.join(__dirname, '..', 'lib', 'chunk-log-bootstrap-silent.js'),
    off: path.join(__dirname, '..', 'lib', 'chunk-log-bootstrap-off.js'),
};
const INTERNAL_LOG_ATTRIBUTE_TAIL_BOOTSTRAP_MODULE = path.join(__dirname, '..', 'lib', 'log-attribute-tail-bootstrap-off.js');

function normalizeRules(rules) {
    if (!rules) {
        return [];
    }

    return Array.isArray(rules) ? rules.slice() : [rules];
}

function resolveInstrumentationOptions(options = {}) {
    const instrumentationOptions = options.instrumentation;

    if (instrumentationOptions === false) {
        return { enabled: false };
    }

    const normalizedOptions = instrumentationOptions && typeof instrumentationOptions === 'object'
        ? instrumentationOptions
        : {};

    return {
        enabled: normalizedOptions.enabled !== false,
        include: normalizedOptions.include,
        exclude: normalizedOptions.exclude,
        instrumentationSource: typeof normalizedOptions.instrumentationSource === 'string' && normalizedOptions.instrumentationSource
            ? normalizedOptions.instrumentationSource
            : DEFAULT_INSTRUMENTATION_SOURCE,
    };
}

function createNetSuiteWrapperInstrumentationRule(options = {}, config = {}) {
    const instrumentationOptions = resolveInstrumentationOptions(options);
    if (!instrumentationOptions.enabled) {
        return null;
    }

    return {
        test: /\.[cm]?[jt]sx?$/i,
        enforce: 'pre',
        include: instrumentationOptions.include || config.context,
        exclude: instrumentationOptions.exclude || [/node_modules/, /\.d\.ts$/i],
        use: [{
            loader: path.join(__dirname, 'instrumentation-loader.js'),
            options: {
                functionContextModule: FUNCTION_CONTEXT_MODULE_PATH,
                trackedScriptEntryModule: TRACKED_SCRIPT_ENTRY_MODULE_PATH,
                instrumentationSource: instrumentationOptions.instrumentationSource,
                defaultScopeKey: resolveDefaultScopeKey(options),
            },
        }],
    };
}

// The context is where relative entry requests resolve from (webpack's own default is the working directory). It
// is how a client script entry is recognized, so it can be left without the bootstrap.
function createNetSuiteWrapperWebpackEntries(entries, options = {}, entryContext = process.cwd()) {
    const resolvedOptions = loadNetSuiteWrapperConfig(options);
    const bootstrapModules = [];

    if (resolvedOptions.traceLog) {
        bootstrapModules.push(INTERNAL_TRACE_LOG_BOOTSTRAP_MODULE);
    }

    const chunkLogBootstrapModule = INTERNAL_CHUNK_LOG_BOOTSTRAP_MODULES[resolvedOptions.chunkLogging];
    if (chunkLogBootstrapModule) {
        bootstrapModules.push(chunkLogBootstrapModule);
    }

    if (resolvedOptions.logAttributeTail === false) {
        bootstrapModules.push(INTERNAL_LOG_ATTRIBUTE_TAIL_BOOTSTRAP_MODULE);
    }

    if (resolvedOptions.telemetryBootstrap) {
        bootstrapModules.push(INTERNAL_BOOTSTRAP_MODULE);
    }

    bootstrapModules.push(...(resolvedOptions.bootstrapModules || []).filter(Boolean));

    if (bootstrapModules.length === 0) {
        return entries;
    }

    return normalizeWebpackEntry(entries, bootstrapModules, entryContext);
}

function isWebpackEntryDescriptor(entryValue) {
    if (!entryValue || typeof entryValue !== 'object' || Array.isArray(entryValue)) {
        return false;
    }

    return Object.prototype.hasOwnProperty.call(entryValue, 'import');
}

// True when one of an entry's modules is a client script file, which gets no bootstrap (lib/client-script.js says
// why). Only path requests are read; a bare package request is never a client script.
function namesClientScriptEntry(entryValue, entryContext, isClientScriptFile) {
    let entryRequests = [];
    if (typeof entryValue === 'string') {
        entryRequests = [entryValue];
    } else if (Array.isArray(entryValue)) {
        entryRequests = entryValue;
    } else if (isWebpackEntryDescriptor(entryValue)) {
        entryRequests = [].concat(entryValue.import || []);
    }

    return entryRequests.some((entryRequest) => typeof entryRequest === 'string'
        && (path.isAbsolute(entryRequest) || entryRequest.startsWith('.'))
        && isClientScriptFile(path.resolve(entryContext, entryRequest)));
}

function rewriteWebpackEntryValue(entryValue, bootstrapModules, entryContext, isClientScriptFile) {
    if (namesClientScriptEntry(entryValue, entryContext, isClientScriptFile)) {
        return entryValue;
    }

    if (typeof entryValue === 'string' || Array.isArray(entryValue)) {
        return prependUniqueModules(entryValue, bootstrapModules);
    }

    if (isWebpackEntryDescriptor(entryValue)) {
        return {
            ...entryValue,
            import: prependUniqueModules(entryValue.import || [], bootstrapModules),
        };
    }

    if (!entryValue || typeof entryValue !== 'object') {
        return entryValue;
    }

    return Object.fromEntries(Object.entries(entryValue).map(([entryName, nestedEntryValue]) => [
        entryName,
        rewriteWebpackEntryValue(nestedEntryValue, bootstrapModules, entryContext, isClientScriptFile),
    ]));
}

function normalizeWebpackEntry(entries, bootstrapModules, entryContext) {
    const isClientScriptFile = createClientScriptFileCheck();
    if (typeof entries === 'function') {
        return async (...args) => rewriteWebpackEntryValue(await entries(...args), bootstrapModules, entryContext, isClientScriptFile);
    }

    return rewriteWebpackEntryValue(entries, bootstrapModules, entryContext, isClientScriptFile);
}

function createNetSuiteWrapperWebpackPlugins(options = {}) {
    const webpack = loadWebpack();
    const resolvedOptions = loadNetSuiteWrapperConfig(options);
    const packageName = resolvedOptions.packageName || DEFAULT_PACKAGE_NAME;
    const runtimeDir = resolvedOptions.runtimeDir ? path.resolve(resolvedOptions.runtimeDir) : undefined;
    const overrideModules = resolveOverrideModules(resolvedOptions);
    const isClientScriptFile = createClientScriptFileCheck();
    const plugins = overrideModules.map((moduleName) => {
        const matcher = new RegExp(`^N/${moduleName}$`);

        return new webpack.NormalModuleReplacementPlugin(matcher, (resource) => {
            if (isWrapperContext(resource.context, runtimeDir, packageName)) {
                return;
            }

            // A client script keeps NetSuite's own module; the externals function marks it external.
            if (isClientScriptFile(resource.contextInfo && resource.contextInfo.issuer)) {
                return;
            }

            resource.request = createWrapperModuleRequest(moduleName, {
                packageName,
                runtimeDir,
            });
        });
    });

    if (resolvedOptions.telemetryBootstrap) {
        plugins.push(new webpack.DefinePlugin({
            __NETSUITE_WRAPPER_AUTO_SINK_MODULE__: JSON.stringify(resolvedOptions.telemetryBootstrap.sinkModule),
            __NETSUITE_WRAPPER_AUTO_SINK_EXPORT__: JSON.stringify(resolvedOptions.telemetryBootstrap.sinkExport),
            __NETSUITE_WRAPPER_AUTO_SCOPE_KEY__: JSON.stringify(resolvedOptions.telemetryBootstrap.scopeKey),
            __NETSUITE_WRAPPER_AUTO_RECORD_EXPORT__: JSON.stringify(resolveExporterSettings(resolvedOptions.telemetryBootstrap).recordExport),
            __NETSUITE_WRAPPER_AUTO_HTTPS_EXPORT__: JSON.stringify(resolveExporterSettings(resolvedOptions.telemetryBootstrap).httpsExport),
        }));
    }

    return plugins;
}

function createNetSuiteWrapperWebpackExternals(options = {}) {
    const resolvedOptions = loadNetSuiteWrapperConfig(options);
    const packageName = resolvedOptions.packageName || DEFAULT_PACKAGE_NAME;
    const runtimeDir = resolvedOptions.runtimeDir ? path.resolve(resolvedOptions.runtimeDir) : undefined;
    const overrideModules = resolveOverrideModules(resolvedOptions);
    const overrideRequests = createOverrideRequestSet(overrideModules);
    const isClientScriptFile = createClientScriptFileCheck();

    return function netsuiteWrapperExternals({ context, request, contextInfo }, callback) {
        if (!/^N\//.test(request)) {
            return callback();
        }

        // A client script loads NetSuite's own module, never the wrapper's (lib/client-script.js says why).
        if (isClientScriptFile(contextInfo && contextInfo.issuer)) {
            return callback(null, 'amd ' + request);
        }

        if (overrideRequests.has(request) && !isWrapperContext(context, runtimeDir, packageName)) {
            return callback();
        }

        return callback(null, 'amd ' + request);
    };
}

function normalizeExternals(externals) {
    if (!externals) {
        return [];
    }

    return Array.isArray(externals) ? externals.slice() : [externals];
}

function normalizePlugins(plugins) {
    if (!plugins) {
        return [];
    }

    return Array.isArray(plugins) ? plugins.slice() : [plugins];
}

function applyNetSuiteWrapperWebpack(config, options = {}) {
    const instrumentationRule = createNetSuiteWrapperInstrumentationRule(options, config);

    return {
        ...config,
        entry: createNetSuiteWrapperWebpackEntries(config.entry || {}, options, config.context || process.cwd()),
        plugins: [
            ...createNetSuiteWrapperWebpackPlugins(options),
            ...normalizePlugins(config.plugins),
        ],
        module: instrumentationRule ? {
            ...(config.module || {}),
            rules: [
                instrumentationRule,
                ...normalizeRules(config.module && config.module.rules),
            ],
        } : config.module,
        externals: [
            createNetSuiteWrapperWebpackExternals(options),
            ...normalizeExternals(config.externals),
        ],
    };
}

module.exports = {
    DEFAULT_OVERRIDE_MODULES,
    applyNetSuiteWrapperWebpack,
    createNetSuiteWrapperInstrumentationRule,
    createNetSuiteWrapperWebpackEntries,
    createNetSuiteWrapperWebpackExternals,
    createNetSuiteWrapperWebpackPlugins,
};