// Keep diagnostic evidence ahead of passing TAP output and shell-command wrappers.
export function summarizeTestFailure(value, limit = 2200) {
    const lines = String(value || '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
    if (lines.some(line => /^FAIL: /.test(line))) return String(value).trim().slice(0, limit);
    const failures = [];
    for (let index = 0; index < lines.length; index++) {
        const match = lines[index].match(/^\s*not ok \d+\s*-\s*(.+)/);
        if (!match) continue;
        const details = [];
        for (let next = index + 1; next < lines.length; next++) {
            const line = lines[next].trim();
            if (/^(?:# Subtest:|(?:not )?ok \d+\b|1\.\.\d+|# (?:tests|pass|fail)\b)/.test(line)) break;
            if (!line || /^(?:at |TestContext\.|Test\.|async |file:\/\/|test at |stack:|duration_ms:|type:|location:|failureType:|---|\.\.\.)/.test(line)) continue;
            details.push(line);
        }
        failures.push({ name: match[1], details: details.join('\n') });
    }
    // Node's spec reporter lists failures twice: names first, then assertion diffs.
    // A truncated receipt can contain only the first listing; keep those names too.
    if (!failures.length) {
        let current;
        for (const raw of lines) {
            const line = raw.trim();
            const match = line.match(/^\u2716\s+(.+?)\s+\(\d+(?:\.\d+)?ms\)$/);
            if (match) {
                current = { name: match[1], details: '' };
                failures.push(current);
            } else if (!raw.startsWith(' ') || /^at\s/.test(line)) {
                current = null;
            } else if (current && line && current.details.length < limit) {
                current.details += line + '\n';
            }
        }
    }
    const byName = new Map();
    for (const item of failures) {
        if (!byName.has(item.name) || item.details.length > byName.get(item.name).details.length) byName.set(item.name, item);
    }
    const unique = [...byName.values()];
    if (unique.length) {
        const names = unique.map(item => `FAIL: ${item.name}`).join('\n');
        const available = Math.max(0, limit - names.length - 1);
        const perFailure = Math.floor(available / unique.length);
        const details = unique.map(item => item.details && (`[${item.name}] ${item.details.trim()}`).slice(0, perFailure)).filter(Boolean).join('\n');
        return `${names}\n${details}`.trim().slice(0, limit);
    }
    const clean = lines.map(line => line.trim()).filter(line => line &&
        !/^(?:at |TestContext\.|Test\.|async |file:\/\/|test at |# Subtest:|ok \d+\b|duration_ms:|type:|TAP version|---|\.\.\.)/.test(line));
    const errors = clean.filter(line => /(?:\b(?:Error|Exception)\b|\b[A-Za-z]+Error:|ERR_|error:)/.test(line) && !/^Command failed:/.test(line));
    return [...new Set(errors.length ? errors : clean)].join('\n').slice(0, limit);
}
