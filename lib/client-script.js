const fs = require('fs');
const path = require('path');

// The wrapper is for server scripts only. A client script runs in the browser, where NetSuite will not load the
// server-only modules the runtime declares (N/cache), so a client script that loads the wrapper fails to load at
// all. Every builder asks these helpers before it instruments a file, adds the bootstrap to it, or points its N/*
// imports at the wrapper.

const LEADING_COMMENT_PATTERN = /^\s*((?:\/\*[\s\S]*?\*\/\s*|\/\/[^\r\n]*\r?\n\s*)+)/;
const CLIENT_SCRIPT_TYPE_PATTERN = /@NScriptType\s+ClientScript\b/i;

/** True for a source whose header marks it `@NScriptType ClientScript`. */
function isClientScriptSource(source) {
    const leadingCommentMatch = String(source || '').match(LEADING_COMMENT_PATTERN);
    return Boolean(leadingCommentMatch && CLIENT_SCRIPT_TYPE_PATTERN.test(leadingCommentMatch[1]));
}

/**
 * Returns a check that tells whether a file on disk is a client script, reading each file once. A path that is
 * not a readable file (a virtual module id, a bare package name) is not a client script.
 */
function createClientScriptFileCheck() {
    const clientScriptByFile = new Map();

    return function isClientScriptFile(filePath) {
        if (typeof filePath !== 'string' || !filePath || filePath.startsWith('\0')) {
            return false;
        }

        const resolvedPath = path.resolve(filePath);
        if (!clientScriptByFile.has(resolvedPath)) {
            let isClientScript = false;
            try {
                isClientScript = isClientScriptSource(fs.readFileSync(resolvedPath, 'utf8'));
            } catch (_error) {
                isClientScript = false;
            }

            clientScriptByFile.set(resolvedPath, isClientScript);
        }

        return clientScriptByFile.get(resolvedPath);
    };
}

module.exports = {
    createClientScriptFileCheck,
    isClientScriptSource,
};
