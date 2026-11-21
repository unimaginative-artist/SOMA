export function isTestFileTarget(file = '') {
    return /(?:^|\/)tests?\/|(?:^|\/)(?:test[-_]|(?:prove|verify|probe)-)|\.(?:test|spec)\.[cm]?js$/i.test(file);
}

export function testFilesInText(text = '') {
    const files = [];
    const pattern = /[`"']([^`"'\r\n]+\.(?:mjs|cjs|js))[`"']|((?:[A-Za-z]:[\\/]|\.?\.?[\\/])?[\w./\\-]+\.(?:mjs|cjs|js))\b/gi;
    for (const match of String(text).matchAll(pattern)) {
        const file = String(match[1] || match[2]).trim().replace(/\\/g, '/');
        if (!files.includes(file)) files.push(file);
    }
    return files;
}

export function parseTestExecutionRequest(text = '') {
    const value = String(text).trim();
    if (/[;&|]|\b(?:then|and)\s+(?:edit|fix|repair|write|modify|delete|deploy|install)\b/i.test(value)) return null;
    const command = value.replace(/^(?:ok(?:ay)?|yes|yeah)[,!\s]+/i, '')
        .replace(/^(?:let['’]?s|lets)\s+/i, '')
        .replace(/^(?:please\s+|(?:can|could|would|will)\s+you\s+(?:please\s+)?)/i, '');
    if (!/^(?:run|execute|rerun|re-run)\s+(?:(?:the|that|this|those|these|a)\s+)?(?:tests?\b|test\s+suite\b|[\s\S]*\.(?:mjs|cjs|js)\b)/i.test(command)) return null;
    const testFiles = testFilesInText(command);
    const explicitTest = /^(?:run|execute|rerun|re-run)\s+(?:(?:the|that|this|those|these|a)\s+)?tests?(?:\s|$)/i.test(command);
    if (!explicitTest && (!testFiles.length || testFiles.some(file => !isTestFileTarget(file)))) return null;
    return { testFiles };
}

export function verificationTask(testFiles = [], rawRequest = '') {
    const needsClarification = testFiles.length === 0 || testFiles.length > 4;
    return { kind: 'verification', category: 'verification', domain: 'software',
        title: needsClarification ? 'Test target required' : `Run tests: ${testFiles.join(', ')}`,
        description: needsClarification ? rawRequest : `Run these existing test files once and report their actual results: ${testFiles.map(file => JSON.stringify(file)).join(', ')}. Do not modify code or attempt repairs.`,
        testFiles, rawRequest, needsClarification };
}
