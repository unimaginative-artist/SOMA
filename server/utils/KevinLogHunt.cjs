'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const JSZip = require('jszip');

const execute = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const RELEASE = Object.freeze({
    version: '4.4.0', bytes: 16472955,
    sha256: 'ec2670062531723856e278b058473512884e8c5b8d2d1ad60e48c0c868fbf339',
    url: 'https://github.com/Yamato-Security/hayabusa/releases/download/v4.4.0/hayabusa-4.4.0-win-x64.zip',
    executable: 'hayabusa-4.4.0-win-x64.exe'
});
const RULES = Object.freeze([
    Object.freeze({ id: 'c2f690ac-53f8-4745-8cfe-7127dda28c74', title: 'Security Log Cleared',
        file: 'rules/hayabusa/builtin/Security/Default/Sec_1102_High_SecLogCleared.yml', author: 'Zach Mathis',
        channel: 'Security', eventIds: [1102], severity: 'high', maturity: 'stable' }),
    Object.freeze({ id: 'e6c2628d-e4dc-0b32-e087-1c205385af72', title: 'Windows Defender Real-time Protection Disabled',
        file: 'rules/sigma/builtin/windefend/win_defender_real_time_protection_disabled.yml', author: 'J\u00e1n Tren\u010dansk\u00fd, frack113',
        channel: 'Microsoft-Windows-Windows Defender/Operational', eventIds: [5001], severity: 'high', maturity: 'stable' }),
    Object.freeze({ id: '13020ca6-8f32-26e1-25d6-1f727e58de89', title: 'Windows Defender Exclusions Added',
        file: 'rules/sigma/builtin/windefend/win_defender_config_change_exclusion_added.yml', author: 'Christian Burkard (Nextron Systems)',
        channel: 'Microsoft-Windows-Windows Defender/Operational', eventIds: [5007], severity: 'medium', maturity: 'stable' })
]);
const CHANNELS = Object.freeze([...new Set(RULES.map(rule => rule.channel))]);
const RULES_COMMIT = 'e9a98d49313eed67fe1a2c21c0b108e04fdebe66';
const CAP = 500;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/;
let providerRoot = null;
try { providerRoot = path.join(os.userInfo().homedir, 'AppData', 'Local', 'Soma', 'KevinLogHunt'); } catch { /* Unavailable user. */ }

const COLLECTION = [
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "$start=[DateTime]::UtcNow.AddHours(-24); $finish=[DateTime]::UtcNow; $output=@{events=@();coverage=@()}",
    "foreach($channel in @('Security','Microsoft-Windows-Windows Defender/Operational')) {",
    " try {",
    "  if(!(Get-WinEvent -ListLog $channel).IsEnabled){throw 'disabled'}",
    "  $ids=if($channel -eq 'Security'){@(1102)}else{@(5001,5007)}",
    "  $rows=@(); try{$rows=@(Get-WinEvent -FilterHashtable @{LogName=$channel;Id=$ids;StartTime=$start;EndTime=$finish} -MaxEvents 501)}",
    "  catch {if($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound,*'){throw}}",
    "  $output.coverage+=@{channel=$channel;status=$(if($rows.Count -gt 500){'partial'}else{'checked'});count=[Math]::Min(500,$rows.Count)}",
    "  foreach($record in @($rows | Select-Object -First 500)) {",
    "   $xml=[xml]$record.ToXml(); $value=''",
    "   foreach($d in $xml.Event.EventData.Data){if($d.GetAttribute('Name') -eq 'New Value' -and $d.InnerText.Contains('\\Microsoft\\Windows Defender\\Exclusions')){$value='\\Microsoft\\Windows Defender\\Exclusions'}}",
    "   $output.events+=@{Event=@{System=@{Channel=$channel;EventID=$record.Id;EventRecordID=$record.RecordId;Computer='LOCAL';Provider_attributes=@{Name=$record.ProviderName};",
    "    TimeCreated_attributes=@{SystemTime=$record.TimeCreated.ToUniversalTime().ToString('o')}};EventData=@{'New Value'=$value}}}",
    "  }",
    " } catch {$output.coverage+=@{channel=$channel;status='unavailable';count=0}}",
    "}",
    "$output.from=$start.ToString('o');$output.to=$finish.ToString('o');ConvertTo-Json -InputObject $output -Depth 8 -Compress"
].join('\n');

async function collectWindows() {
    const windows = process.env.SystemRoot || 'C:\\Windows';
    const executable = path.win32.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await execute(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(COLLECTION, 'utf16le').toString('base64')],
        { windowsHide: true, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout);
}

function normalizeCollection(raw) {
    const validTime = value => typeof value === 'string' && ISO.test(value) && Number.isFinite(Date.parse(value));
    if (!Array.isArray(raw?.events) || raw.events.length > CAP * CHANNELS.length || !Array.isArray(raw.coverage)
        || raw.coverage.length !== CHANNELS.length || new Set(raw.coverage.map(row => row.channel)).size !== CHANNELS.length
        || !validTime(raw.from) || !validTime(raw.to) || Date.parse(raw.to) < Date.parse(raw.from)) throw new Error('Invalid collection');
    const seen = new Set();
    const events = raw.events.map(row => {
        const sys = row?.Event?.System;
        const ts = sys?.TimeCreated_attributes?.SystemTime;
        const rules = RULES.filter(rule => rule.channel === sys?.Channel && rule.eventIds.includes(sys.EventID));
        const key = sys?.Channel + ':' + sys?.EventRecordID;
        if (!rules.length || !Number.isSafeInteger(sys.EventRecordID) || sys.EventRecordID <= 0 || !validTime(ts)
            || Date.parse(ts) < Date.parse(raw.from) || Date.parse(ts) > Date.parse(raw.to) || seen.has(key)) throw new Error('Invalid event identity');
        const provider = sys.Provider_attributes?.Name;
        if (provider !== (sys.Channel === 'Security' ? 'Microsoft-Windows-Eventlog' : 'Microsoft-Windows-Windows Defender')) throw new Error('Unexpected provider');
        seen.add(key);
        const value = row.Event.EventData?.['New Value'];
        return { Event: { System: { Channel: sys.Channel, EventID: sys.EventID, EventRecordID: sys.EventRecordID, Computer: 'LOCAL',
            Provider_attributes: { Name: provider }, TimeCreated_attributes: { SystemTime: ts } },
        EventData: { 'New Value': typeof value === 'string' && value.includes('\\Microsoft\\Windows Defender\\Exclusions')
            ? '\\Microsoft\\Windows Defender\\Exclusions' : '' } } };
    });
    const coverage = CHANNELS.map(channel => {
        const check = raw.coverage.find(row => row.channel === channel);
        const count = events.filter(row => row.Event.System.Channel === channel).length;
        if (!check || !['checked', 'partial', 'unavailable'].includes(check.status) || check.count !== count
            || count > CAP || check.status === 'unavailable' && count) throw new Error('Invalid collection coverage');
        return { channel, status: check.status, count };
    });
    return { events, coverage, from: raw.from, to: raw.to };
}

function verifyArchive(bytes) {
    return bytes.length === RELEASE.bytes && sha256(bytes) === RELEASE.sha256;
}

async function unpackReviewed(bytes, directory) {
    if (!verifyArchive(bytes)) throw new Error('Hayabusa archive integrity mismatch');
    const zip = await JSZip.loadAsync(bytes);
    let total = 0;
    const files = Object.values(zip.files).filter(entry => !entry.dir && (
        entry.name === RELEASE.executable || entry.name.startsWith('config/') && !entry.name.includes('html_report/')
        || entry.name.startsWith('rules/config/') || RULES.some(rule => rule.file === entry.name)));
    if (files.length > 200 || !files.some(file => file.name === RELEASE.executable) || !RULES.every(rule => files.some(file => file.name === rule.file))) {
        throw new Error('Release layout mismatch');
    }
    for (const entry of files) {
        if (entry.unsafeOriginalName !== entry.name || !/^[a-zA-Z0-9_.\/-]+$/.test(entry.name)
            || entry.name.split('/').includes('..') || path.isAbsolute(entry.name)) throw new Error('Invalid release path');
        const data = await entry.async('nodebuffer');
        total += data.length;
        if (data.length > 15 * 1024 * 1024 || total > 24 * 1024 * 1024) throw new Error('Release extraction limit');
        const rule = RULES.find(rule => rule.file === entry.name);
        const output = rule ? path.join(directory, 'reviewed-rules', rule.id + '.yml') : path.join(directory, ...entry.name.split('/'));
        await fs.mkdir(path.dirname(output), { recursive: true });
        await fs.writeFile(output, data, { flag: 'wx' });
    }
}

async function runEngine(directory, collection) {
    if (!collection.events.length) return [];
    const input = path.join(directory, 'input.jsonl');
    const output = path.join(directory, 'timeline.jsonl');
    // Hayabusa's JSON reader expects flattened NXLog fields, not its internal EVTX-shaped object.
    await fs.writeFile(input, collection.events.map(({ Event: { System: sys, EventData: data } }) => JSON.stringify({
        Channel: sys.Channel, EventID: sys.EventID, RecordNumber: sys.EventRecordID, Hostname: 'LOCAL',
        SourceName: sys.Provider_attributes.Name, '@timestamp': sys.TimeCreated_attributes.SystemTime, ...data
    })).join('\n') + '\n', { flag: 'wx' });
    const { stdout, stderr } = await execute(path.join(directory, RELEASE.executable), [
        'dfir-timeline', '--json-input', '--file', input, '--rules', path.join(directory, 'reviewed-rules'),
        '--rules-config', path.join(directory, 'rules', 'config'), '--no-wizard', '--threads', '1',
        '--output-type', 'jsonl', '--output', output, '--profile', 'standard',
        '--disable-abbreviations', '--no-field-data-mapping', '--iso-8601', '--no-color'
    ], { cwd: directory, windowsHide: true, timeout: 30_000, maxBuffer: 512 * 1024, env: {
        SystemRoot: process.env.SystemRoot || 'C:\\Windows', WINDIR: process.env.SystemRoot || 'C:\\Windows',
        PATH: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), TEMP: directory, TMP: directory
    } });
    const summary = stdout.replace(/\x1b\[[0-9;]*m/g, '');
    const loaded = Number(summary.match(/Total detection rules:\s*([\d,]+)/)?.[1]?.replaceAll(',', ''));
    const processed = Number(summary.match(/Events with hits\s*\/\s*Total events:\s*[\d,]+\s*\/\s*([\d,]+)/)?.[1]?.replaceAll(',', ''));
    if (stderr?.trim() || /\[ERROR\]|Failed to|No rules were loaded|Error loading|Skipped a malformed/i.test(summary)
        || loaded !== RULES.length || processed !== collection.events.length) throw new Error('Hayabusa did not confirm the exact rule and event counts');
    const stat = await fs.lstat(output);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('Invalid analysis output');
    const data = await fs.readFile(output, 'utf8');
    return data.split(/\r?\n/).filter(Boolean).map(row => JSON.parse(row));
}

function summarizeMatches(rows, collection) {
    if (!Array.isArray(rows) || rows.length > CAP * CHANNELS.length * RULES.length) throw new Error('Invalid result count');
    const seen = new Set();
    return rows.map(row => {
        const rule = RULES.find(rule => rule.id === row.RuleID);
        const recordId = Number(row.RecordID);
        const input = collection.events.find(event => event.Event.System.EventRecordID === recordId
            && event.Event.System.Channel === row.Channel);
        if (!rule || !input || rule.channel !== row.Channel || !rule.eventIds.includes(Number(row.EventID))
            || input.Event.System.EventID !== Number(row.EventID)) throw new Error('Result is not bound to reviewed inputs');
        const key = rule.id + ':' + rule.channel + ':' + recordId;
        if (seen.has(key)) return null;
        seen.add(key);
        return { id: key, ruleId: rule.id, title: rule.title, author: rule.author, maturity: rule.maturity,
            severity: rule.severity, channel: rule.channel, recordId, eventId: input.Event.System.EventID,
            at: input.Event.System.TimeCreated_attributes.SystemTime,
            ruleSource: 'https://github.com/Yamato-Security/hayabusa-rules/blob/' + RULES_COMMIT + '/' + rule.file.slice('rules/'.length) };
    }).filter(Boolean);
}

class KevinLogHunt {
    constructor({ root = providerRoot, platform = process.platform, collect = collectWindows, engine = runEngine, onFinished = () => {} } = {}) {
        Object.assign(this, { root, platform, collect, engine, onFinished });
        this.current = { state: 'idle' };
    }
    async status() {
        let ready = false;
        try { ready = this.platform === 'win32' && !!this.root && (await fs.stat(path.join(this.root, 'release.zip'))).size === RELEASE.bytes; } catch { /* Not installed. */ }
        return { ...this.current, ready, version: RELEASE.version, ruleCount: RULES.length };
    }
    async start() {
        if (this.current.state === 'running') return { accepted: false, reason: 'already_running' };
        this.current = { state: 'running', id: randomUUID(), startedAt: new Date().toISOString() };
        const record = this.current;
        this.pending = this.run(record);
        return { accepted: true, ...record };
    }
    async run(record) {
        let temp;
        let result;
        let reason = 'Provider unavailable or integrity check failed';
        try {
            if (this.platform !== 'win32' || !this.root) throw new Error();
            const file = path.join(this.root, 'release.zip');
            const stat = await fs.lstat(file);
            if (!stat.isFile() || stat.size !== RELEASE.bytes) throw new Error();
            const bytes = await fs.readFile(file);
            if (!verifyArchive(bytes)) throw new Error();
            temp = await fs.mkdtemp(path.join(os.tmpdir(), 'soma-kevin-loghunt-'));
            await unpackReviewed(bytes, temp);
            reason = 'Windows event collection unavailable or invalid';
            const collection = normalizeCollection(await this.collect());
            reason = 'Hayabusa analysis failed; no all-clear can be established';
            const matches = summarizeMatches(await this.engine(temp, collection), collection);
            result = { matches, coverage: collection.coverage, from: collection.from, to: collection.to,
                eventsRead: collection.events.length, sourceHash: sha256(JSON.stringify(collection)),
                status: matches.length ? 'matches_need_review' : collection.coverage.some(row => row.status !== 'checked')
                    ? 'incomplete' : 'no_rule_matches',
                archiveSha256: RELEASE.sha256, version: RELEASE.version, ruleCount: RULES.length };
        } catch { /* Paths, log payloads and engine output remain private. */ }
        finally {
            if (temp) try { await fs.rm(temp, { recursive: true, force: true }); }
            catch { result = null; reason = 'Temporary analysis files could not be removed'; }
            this.current = { ...record, finishedAt: new Date().toISOString(), ...(result ? { state: 'finished', result } : { state: 'failed', error: reason }) };
            try { this.onFinished(this.current); } catch { /* Presentation cannot change the result. */ }
        }
    }
}

module.exports = { KevinLogHunt, RELEASE, RULES, CHANNELS, providerRoot, normalizeCollection, summarizeMatches, runEngine, unpackReviewed, verifyArchive };
