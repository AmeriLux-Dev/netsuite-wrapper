# Builder Setup Docs

This folder contains builder-specific setup guides for `@amerilux/netsuite-wrapper`.

- [Webpack](./webpack.md)
- [Rollup](./rollup.md)
- [Vite](./vite.md)
- [TypeScript AMD (`tsc`)](./tsc.md)

Common pattern across all builders:

1. Install `@amerilux/netsuite-wrapper` in the consumer project.
2. Keep normal `N/*` imports in source files.
3. Add the wrapper integration in the build config.
4. Build normally.
5. Add `netsuite-wrapper.config.js` to name the PerformanceTracker scope key, choose exporters (records, HTTPS), or add bootstrap modules.

`netsuite-wrapper.config.js` is executed through Node's `require(...)` during the build, so only use it from trusted project code.

## Client scripts

The wrapper is for server scripts only. Its runtime loads server-only modules such as `N/cache`, which NetSuite will
not load in the browser, so a client script that loads the wrapper fails to load. Every builder recognizes a client
script by its `@NScriptType ClientScript` header and:

- never instruments it,
- never adds the telemetry bootstrap to it,
- keeps its own `N/*` imports on NetSuite's modules instead of the wrapper's.

The `tsc` helper also leaves every module a client script loads as tsc wrote it, because each module is a file of its
own that the browser loads. If server scripts load one of those modules too, it stays uninstrumented for them as
well, and the build prints a warning naming it.

A bundler (webpack, Rollup, Vite) keeps one copy of each module for every entry in a build, so it cannot do that for
the modules a client script imports: those still get the wrapper's `N/*` modules. Build client scripts in a
configuration of their own, without the wrapper.