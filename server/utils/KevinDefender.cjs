'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');

const exec = promisify(execFile);
const SCAN_LIMIT = 100;
const THREAT_LIMIT = 30;
const START_WINDOW = 120_000;
const FOLLOW_WINDOW = 12 * 60 * 60 * 1000;
const PROTECTION_HISTORY_WINDOW = 14 * 24 * 60 * 60 * 1000;
const SCANS = new Map([['quick', 'QuickScan'], ['full', 'FullScan']]);
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/;
const GUID = /^\{?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\}?$/i;
const iso = value => typeof value === 'string' && ISO.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
const guid = value => typeof value === 'string' && GUID.test(value) ? value.replace(/[{}]/g, '').toLowerCase() : null;
const bool = value => typeof value === 'boolean' ? value : null;
const code = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const PROBE = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    'function Stamp($d) { if ($d -is [datetime] -and $d.Year -gt 1900) { $d.ToUniversalTime().ToString("o") } }',
    '$out = @{}',
    'try {',
    '  $s = Get-MpComputerStatus',
    '  if ($null -ne $s) { $out.protection = @{',
    '    mode = [string]$s.AMRunningMode; service = $s.AMServiceEnabled; antivirus = $s.AntivirusEnabled;',
    '    realTime = $s.RealTimeProtectionEnabled; tamperProtection = $s.IsTamperProtected;',
    '    signaturesOutOfDate = $s.DefenderSignaturesOutOfDate; definitionVersion = $s.AntivirusSignatureVersion;',
    '    definitionsUpdatedAt = (Stamp $s.AntivirusSignatureLastUpdated);',
    '    quickScanEndedAt = (Stamp $s.QuickScanEndTime); fullScanEndedAt = (Stamp $s.FullScanEndTime) } }',
    '} catch { }',
    "try {",
    "  $log = 'Microsoft-Windows-Windows Defender/Operational'",
    '  if (!(Get-WinEvent -ListLog $log).IsEnabled) { throw "Log disabled" }',
    '  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '  $events = @()',
    '  try { $events = @(Get-WinEvent -FilterHashtable @{ LogName = $log; Id = 1000,1001,1002; StartTime = (Get-Date).AddDays(-7) } -MaxEvents 101) }',
    '  catch { if ($_.FullyQualifiedErrorId -notlike "NoMatchingEventsFound,*") { throw } }',
    '  $out.scans = @($events | ForEach-Object {',
    '    $fields = @{}',
    "    foreach ($item in ([xml]$_.ToXml()).Event.EventData.Data) { $fields[$item.GetAttribute('Name')] = $item.InnerText }",
    "    $params = $fields['Scan Parameters']",
    "    $mode = switch ($params) { 'Quick Scan' {'quick'} 'Full Scan' {'full'} default {'unknown'} }",
    "    @{ eventId = $_.Id; recordId = $_.RecordId; at = (Stamp $_.TimeCreated); scanId = $fields['Scan ID'];",
    "       mode = $mode; currentAccount = ($fields['SID'] -eq $sid); systemAccount = ($fields['SID'] -eq 'S-1-5-18') }",
    '  })',
    '} catch { }',
    '$names = @{}',
    'try { Get-MpThreat | Select-Object -First 500 | ForEach-Object { $names[[string]$_.ThreatID] = [string]$_.ThreatName } } catch { }',
    'try {',
    '  $out.threats = @(Get-MpThreatDetection | Sort-Object LastThreatStatusChangeTime,InitialDetectionTime -Descending | Select-Object -First 31 | ForEach-Object {',
    '    @{ detectionId = $_.DetectionID; threatId = [string]$_.ThreatID; statusId = $_.ThreatStatusID; actionSuccess = $_.ActionSuccess;',
    '       threatName = $names[[string]$_.ThreatID];',
    '       detectedAt = (Stamp $_.InitialDetectionTime); changedAt = (Stamp $_.LastThreatStatusChangeTime);',
    '       remediatedAt = (Stamp $_.RemediationTime); errorCode = $_.ThreatStatusErrorCode }',
    '  })',
    '} catch { }',
    'ConvertTo-Json -InputObject $out -Depth 5 -Compress'
].join('\n');

async function powershell(script, timeout) {
    const windows = process.env.SystemRoot || 'C:\\Windows';
    const executable = path.win32.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (!/^[a-z]:\\/i.test(executable)) throw new Error('Windows PowerShell path unavailable');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    return exec(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, timeout, maxBuffer: 256 * 1024 });
}

async function readWindows() {
    const { stdout } = await powershell(PROBE, 9_000);
    return JSON.parse(stdout);
}

async function launchScan(mode) {
    const scanType = SCANS.get(mode);
    if (!scanType) throw new Error('Invalid Defender scan mode');
    await powershell("$ErrorActionPreference = 'Stop'; Start-MpScan -ScanType " + scanType, FOLLOW_WINDOW);
}

function normalizeSnapshot(raw, now = Date.now()) {
    const p = raw?.protection;
    const protection = typeof p?.mode === 'string' && p.mode && bool(p.antivirus) !== null ? {
        mode: /^(?:Normal|Passive Mode|EDR Block Mode|SxS Passive Mode|Not running)$/i.test(p.mode) ? p.mode : 'Unknown',
        service: bool(p.service), antivirus: p.antivirus, realTime: bool(p.realTime), tamperProtection: bool(p.tamperProtection),
        signaturesOutOfDate: bool(p.signaturesOutOfDate),
        definitionVersion: typeof p.definitionVersion === 'string' && /^\d+(?:\.\d+){1,5}$/.test(p.definitionVersion) ? p.definitionVersion : null,
        definitionsUpdatedAt: iso(p.definitionsUpdatedAt),
        quickScanEndedAt: iso(p.quickScanEndedAt), fullScanEndedAt: iso(p.fullScanEndedAt)
    } : null;
    function scanEvent(row) {
        const eventId = code(row?.eventId);
        const recordId = code(row?.recordId);
        const at = iso(row?.at);
        const scanId = guid(row?.scanId);
        if (![1000, 1001, 1002].includes(eventId) || !recordId || !at || !scanId) return null;
        return { eventId, recordId, at, scanId, mode: SCANS.has(row.mode) ? row.mode : 'unknown',
            currentAccount: row.currentAccount === true, systemAccount: row.systemAccount === true };
    }
    const scanRecords = Array.isArray(raw?.scans) ? raw.scans.slice(0, SCAN_LIMIT).map(scanEvent) : null;
    const scans = scanRecords?.filter(Boolean).sort((a, b) => a.recordId - b.recordId) || [];
    const scanCoverage = !scanRecords ? 'unavailable'
        : raw.scans.length > SCAN_LIMIT || scans.length !== scanRecords.length ? 'partial' : 'checked';
    const threats = Array.isArray(raw?.threats) ? raw.threats : null;
    const detections = threats?.slice(0, THREAT_LIMIT).flatMap(row => {
        const detectionId = guid(row?.detectionId);
        const detectedAt = iso(row?.detectedAt);
        if (!detectionId || !detectedAt) return [];
        return [{ detectionId, threatId: typeof row.threatId === 'string' && /^\d{1,20}$/.test(row.threatId) ? row.threatId : null,
            threatName: typeof row.threatName === 'string' && /^[a-z][a-z0-9_.+ -]{1,35}:[a-z0-9_.+-]{1,24}\/[a-z0-9_.+! -]{1,80}$/i.test(row.threatName)
                ? row.threatName : null,
            detectedAt, changedAt: iso(row.changedAt), remediatedAt: iso(row.remediatedAt),
            statusId: code(row.statusId), actionSuccess: bool(row.actionSuccess), errorCode: code(row.errorCode) }];
    }) || [];
    return { observedAt: new Date(now).toISOString(), protection, scans, detections,
        coverage: { protection: protection ? 'checked' : 'unavailable', scans: scanCoverage,
            detections: !threats ? 'unavailable' : threats.length !== detections.length ? 'partial' : 'checked' } };
}

function scanPossiblyActive(scans, now) {
    const terminal = new Set(scans.filter(row => row.eventId !== 1000).map(row => row.scanId));
    return scans.some(row => row.eventId === 1000 && !terminal.has(row.scanId) && Date.parse(row.at) >= now - FOLLOW_WINDOW);
}

function matchDefenderRequest(request, snapshot, now = Date.now()) {
    const since = Date.parse(request.requestedAt);
    const recent = snapshot.scans.filter(row => row.recordId > request.baseline && Date.parse(row.at) >= since);
    const starts = recent.filter(row => row.eventId === 1000 && Date.parse(row.at) <= since + START_WINDOW
        && row.mode === request.mode && row.currentAccount && !row.systemAccount);
    if (starts.length > 1) return { state: 'unconfirmed', reason: 'More than one matching Windows scan started' };
    if (!starts.length || snapshot.coverage.scans !== 'checked' && !snapshot.scans.some(row => row.recordId === request.baseline)) {
        if (now >= since + START_WINDOW) return { state: 'unconfirmed', reason: 'No uniquely attributable Windows scan start was observed' };
        return null;
    }
    const start = starts[0];
    const end = recent.find(row => row.scanId === start.scanId && row.recordId > start.recordId && row.eventId !== 1000
        && row.mode === start.mode && Date.parse(row.at) >= Date.parse(start.at));
    if (end) return { state: end.eventId === 1001 ? 'finished' : 'stopped', scanId: start.scanId,
        startRecordId: start.recordId, endRecordId: end.recordId, startedAt: start.at, endedAt: end.at };
    if (now >= since + FOLLOW_WINDOW) return { state: 'unconfirmed', reason: 'No terminal event was available for the observed scan' };
    return { state: 'observed_running', scanId: start.scanId, startRecordId: start.recordId, startedAt: start.at };
}

const ACTION_STATES = new Map([[2, 'cleaned'], [3, 'quarantined'], [4, 'removed'], [5, 'allowed'], [6, 'blocked']]);
function recordedAction(threat) {
    const at = threat.changedAt || threat.remediatedAt;
    if (!at || Date.parse(at) < Date.parse(threat.detectedAt)) return null;
    const status = threat.statusId >= 100 || threat.actionSuccess === false && ACTION_STATES.has(threat.statusId)
        ? 'action_failed' : threat.actionSuccess === true ? ACTION_STATES.get(threat.statusId) : null;
    return status ? { status, at } : null;
}

function defenderRemovalReview(snapshot) {
    const now = Date.parse(snapshot.observedAt);
    const recent = new Map();
    for (const threat of snapshot.detections) {
        const action = recordedAction(threat);
        const changeTime = threat.changedAt || threat.remediatedAt;
        const at = changeTime && Date.parse(changeTime) >= Date.parse(threat.detectedAt) ? changeTime : threat.detectedAt;
        // Keep the latest Windows record for this detection, including non-actionable states.
        const prior = recent.get(threat.detectionId);
        if (prior && Date.parse(prior.at) >= Date.parse(at)) {
            if (Date.parse(prior.at) === Date.parse(at) && (prior.threatId !== threat.threatId || prior.statusId !== threat.statusId
                || prior.actionSuccess !== threat.actionSuccess)) prior.ambiguous = true;
            continue;
        }
        recent.set(threat.detectionId, { ...threat, at, status: action?.status || (threat.statusId === 1 ? 'detected' : null) });
    }
    return [...recent.values()].filter(row => {
        const age = now - Date.parse(row.at);
        return age >= 0 && age < PROTECTION_HISTORY_WINDOW && !row.ambiguous
            && ['detected', 'quarantined', 'action_failed'].includes(row.status);
    })
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
        .map(({ detectionId, threatId, threatName, status, at, detectedAt }) => ({ id: detectionId, threatId, threatName, status, at, detectedAt }));
}

function defenderTimeline(snapshot) {
    const scans = snapshot.scans.map(row => ({
        id: 'defender-scan-' + row.recordId, source: 'defender', at: row.at, recordId: row.recordId,
        mode: row.mode, status: ({ 1000: 'scan_started', 1001: 'scan_finished', 1002: 'scan_stopped' })[row.eventId]
    }));
    const detections = snapshot.detections.flatMap(threat => {
        const event = { source: 'defender', threatId: threat.threatId };
        const rows = [{ ...event, id: threat.detectionId + '-detection', at: threat.detectedAt, status: 'detected' }];
        const action = recordedAction(threat);
        if (action) rows.push({ ...event, id: threat.detectionId + '-action', ...action });
        return rows;
    });
    return [...scans, ...detections];
}

class KevinDefender {
    constructor({ platform = process.platform, read = readWindows, launch = launchScan, now = Date.now } = {}) {
        Object.assign(this, { platform, read, launch, now });
        this.request = null;
        this.cached = null;
        this.inFlight = null;
        this.admitting = false;
    }

    hasPending() {
        return this.admitting || ['requested', 'observed_running'].includes(this.request?.state);
    }

    async snapshot() {
        const now = this.now();
        if (this.cached && now - Date.parse(this.cached.observedAt) < 3000) return this.cached;
        if (!this.inFlight) this.inFlight = Promise.resolve().then(() => this.platform === 'win32' ? this.read() : null)
            .catch(() => null).then(raw => (this.cached = normalizeSnapshot(raw, this.now())))
            .finally(() => { this.inFlight = null; });
        return this.inFlight;
    }

    reconcile(snapshot) {
        if (this.request && ['requested', 'observed_running'].includes(this.request.state)) {
            const change = matchDefenderRequest(this.request, snapshot, this.now());
            if (change) this.request = { ...this.request, ...change };
        }
    }

    async status(localTimeline = []) {
        const snapshot = await this.snapshot();
        this.reconcile(snapshot);
        const { protection, coverage, observedAt } = snapshot;
        const canRequestScan = this.canRequest(snapshot);
        return { protection, coverage, observedAt, request: this.request, canRequestScan, reviewItems: defenderRemovalReview(snapshot),
            timeline: [...defenderTimeline(snapshot), ...localTimeline].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 60) };
    }

    canRequest(snapshot) {
        return snapshot.protection?.mode === 'Normal' && snapshot.protection.service === true && snapshot.protection.antivirus === true
            && snapshot.coverage.scans === 'checked' && !this.hasPending() && !scanPossiblyActive(snapshot.scans, this.now());
    }

    async start(mode, otherScanActive = () => false) {
        if (!SCANS.has(mode)) return { accepted: false, reason: 'invalid_mode' };
        if (this.admitting) return { accepted: false, reason: 'scan_busy_or_unavailable' };
        this.admitting = true;
        try {
            this.cached = null;
            const snapshot = await this.snapshot();
            this.reconcile(snapshot);
            this.admitting = false;
            if (otherScanActive() || !this.canRequest(snapshot)) return { accepted: false, reason: 'scan_busy_or_unavailable' };
            const request = { id: randomUUID(), mode, state: 'requested', requestedAt: new Date(this.now()).toISOString(),
                baseline: snapshot.scans.at(-1)?.recordId || 0, command: 'pending' };
            this.request = request;
            this.cached = null;
            this.pending = Promise.resolve().then(() => this.launch(mode)).then(
                () => this.noteCommand(request.id, 'returned'),
                () => this.noteCommand(request.id, 'failed')
            );
            return { accepted: true, request };
        } finally { this.admitting = false; }
    }

    noteCommand(id, command) {
        if (this.request?.id === id) this.request = { ...this.request, command };
    }
}

module.exports = { KevinDefender, normalizeSnapshot, matchDefenderRequest, defenderTimeline, defenderRemovalReview };
