import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock3, ExternalLink, LoaderCircle, RefreshCw, ScanLine, ShieldCheck } from 'lucide-react';

const button = 'inline-flex min-h-9 items-center gap-2 rounded-md border border-zinc-700 px-3 py-2 text-xs font-semibold text-zinc-100 hover:bg-zinc-800 disabled:opacity-50';
const time = value => value ? new Date(value).toLocaleString() : 'Not recorded';
const state = value => value === true ? 'On' : value === false ? 'Off' : 'Unknown';
const labels = {
  scan_started: 'Scan started', scan_finished: 'Scan finished', scan_stopped: 'Scan stopped',
  detected: 'Threat detected', quarantined: 'Quarantined', cleaned: 'Cleaned', removed: 'Removed',
  blocked: 'Blocked', allowed: 'Allowed', action_failed: 'Action failed',
  audit_incomplete: 'Configuration audit incomplete', audit_findings: 'Configuration findings',
  audit_no_issues: 'No issues in checked configuration',
  indicators_found: 'Spyware indicators need review', incomplete: 'Spyware coverage incomplete',
  no_actionable_matches: 'No actionable matches in checked scope', scan_unavailable: 'Spyware scan failed',
  matches_need_review: 'Event-log rule matches need review', no_rule_matches: 'No reviewed event-log rule matches',
  log_hunt_failed: 'Event-log review failed'
};
const sources = { defender: 'Windows Defender', kevin_audit: 'Kevin configuration audit', zero_breach: 'Zero Breach', hayabusa: 'Hayabusa' };
const requested = {
  requested: 'Request sent. Waiting for a matching Windows scan event.',
  observed_running: 'Windows logged a matching scan start.',
  finished: 'Windows logged completion for the matching scan.',
  stopped: 'Windows logged that the matching scan stopped early.',
  unconfirmed: 'Scan outcome unconfirmed.'
};
const protectionHistory = 'windowsdefender://history';
const reviewAction = {
  detected: 'Match the detection in Windows Security. Choose Quarantine before considering permanent removal.',
  quarantined: 'Match the quarantined item in Windows Security. Choose Remove to permanently delete it, or leave it quarantined.',
  action_failed: 'Match the item in Windows Security and review the failed action. Follow the action offered for that item.'
};

function DefenderRemovalReview({ items, coverage }) {
  return (
    <div className="space-y-3 border-t border-zinc-800 pt-4">
      <h3 className="text-xs font-semibold text-zinc-100">Removal review</h3>
      {coverage !== 'checked' && <p className="text-xs text-amber-300">Defender detection coverage is incomplete.</p>}
      {!items.length && <p className="text-xs text-zinc-400">No recent Defender items to review in the available records.</p>}
      {items.length > 0 && <ul className="divide-y divide-zinc-800">
        {items.map(item => (
          <li key={item.id} className="space-y-2 py-3 text-xs">
            <div className="flex flex-wrap items-start justify-between gap-1">
              <span className="min-w-0 break-words font-semibold text-zinc-100">{item.threatName || (item.threatId ? `Defender threat ${item.threatId}` : 'Defender detection')}</span>
              <span className="text-amber-300">{labels[item.status]}</span>
            </div>
            <p className="text-zinc-400">Detected {time(item.detectedAt)}{item.threatId ? ` · Threat ID ${item.threatId}` : ''}</p>
            <details>
              <summary className="cursor-pointer font-semibold text-zinc-200">Review removal</summary>
              <div className="space-y-2 pt-2">
                <p>{reviewAction[item.status]} Compare the threat name and detection time before acting. Windows may require administrator approval.</p>
                <a className={button} href={protectionHistory}><ExternalLink size={14} /> Open Protection History</a>
              </div>
            </details>
          </li>
        ))}
      </ul>}
    </div>
  );
}

export default function KevinDefenderPanel({ request, refreshToken, spywareRunning }) {
  const [data, setData] = useState(null);
  const [mode, setMode] = useState('quick');
  const [sending, setSending] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [now, setNow] = useState(Date.now);
  const statusVersion = useRef(0);
  const active = ['requested', 'observed_running'].includes(data?.request?.state);
  const refresh = useCallback(async () => {
    const version = ++statusVersion.current;
    setChecking(true);
    try {
      const snapshot = await request('defender');
      if (version === statusVersion.current) { setData(snapshot); setError(''); }
    }
    catch (error) { if (version === statusVersion.current) setError(error.message); }
    finally { if (version === statusVersion.current) setChecking(false); }
  }, [request]);
  useEffect(() => { void refresh(); }, [refresh, refreshToken]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [active, refresh]);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  async function start() {
    if (!data?.canRequestScan || sending || active || spywareRunning) return;
    if (!window.confirm(`Start a ${mode === 'full' ? 'full' : 'quick'} Microsoft Defender scan on this computer? Windows may quarantine or remove detections according to its existing protection policy.`)) return;
    ++statusVersion.current;
    setChecking(false);
    setSending(true);
    setError('');
    try {
      const response = await request('defender/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, consent: true }) });
      setData(previous => ({ ...previous, request: response.request, canRequestScan: false }));
      setError('');
    } catch (error) { setError(error.message); }
    finally { ++statusVersion.current; setChecking(false); setSending(false); }
  }

  const protection = data?.protection;
  const coverage = data?.coverage;
  const scan = data?.request;
  const busy = sending || active || spywareRunning;
  const confirmedFinished = scan?.state === 'finished';
  const uncertain = Boolean(error || ['stopped', 'unconfirmed'].includes(scan?.state));
  const statusLabel = error ? 'Scan status unavailable' : sending ? 'Sending scan request' :
    scan?.state === 'requested' ? 'Waiting for Windows' : scan?.state === 'observed_running' ? 'Scanning for threats' :
    confirmedFinished ? 'Scan completed' : scan?.state === 'stopped' ? 'Scan stopped early' : scan?.state === 'unconfirmed' ? 'Scan outcome unconfirmed' :
    spywareRunning ? 'Another security check is running' : data?.canRequestScan ? 'Ready to scan' : checking ? 'Checking scanner availability' : 'Scanner unavailable';
  const ticking = !error && (sending || active);
  const elapsed = active && Number.isFinite(Date.parse(scan?.requestedAt)) ? Math.max(0, Math.floor((now - Date.parse(scan.requestedAt)) / 1000)) : null;
  const timeline = (data?.timeline || []).filter(event => filter === 'all' || event.source === filter).slice(0, 20);
  const gaps = coverage ? ['protection', 'scans', 'detections'].filter(key => coverage[key] !== 'checked') : [];
  return (
    <section className="space-y-4 pb-6" aria-labelledby="kevin-defender">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 font-semibold text-zinc-100" id="kevin-defender"><ShieldCheck size={16} /> Microsoft Defender</h2>
        <button type="button" className={button} onClick={refresh} disabled={checking} aria-label="Refresh Defender status">
          <RefreshCw size={14} /> {checking ? 'Checking...' : 'Refresh'}
        </button>
      </div>
      <div className="space-y-3 border-b border-zinc-800 pb-4">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex max-w-full items-center gap-2 text-xs">
            Scan
            <select value={mode} onChange={event => setMode(event.target.value)} disabled={busy}
              className="min-h-9 rounded-md border border-zinc-700 bg-zinc-950 px-2 text-zinc-200">
              <option value="quick">Quick</option>
              <option value="full">Full</option>
            </select>
          </label>
          <button id="kevin-scan-now" type="button" className="inline-flex h-14 w-full items-center justify-center gap-2 rounded-md border border-emerald-300 bg-emerald-400 px-4 py-2 text-sm font-semibold text-zinc-950 hover:bg-emerald-300 disabled:border-zinc-700 disabled:bg-zinc-800 disabled:text-zinc-400 sm:w-56"
            onClick={start} disabled={!data?.canRequestScan || busy}>
            {ticking ? <LoaderCircle size={17} className="shrink-0 animate-spin" /> : <ScanLine size={17} className="shrink-0" />}
            {error && active ? 'Status unavailable' : sending ? 'Requesting scan...' : scan?.state === 'observed_running' ? 'Scanning...' : active ? 'Waiting for Windows' : 'Scan now'}
          </button>
        </div>
        <div role="status" aria-live="polite" className="space-y-2 text-xs">
          <p className={`flex items-start gap-2 font-semibold ${uncertain ? 'text-amber-300' : 'text-zinc-100'}`}>
            {uncertain ? <AlertTriangle size={15} className="shrink-0" /> : ticking ? <LoaderCircle size={15} className="shrink-0 animate-spin" /> : confirmedFinished ? <CheckCircle2 size={15} className="shrink-0" /> : <ShieldCheck size={15} className="shrink-0" />}
            {statusLabel}
          </p>
          {ticking && <progress aria-label="Scan activity; percentage unavailable" className="h-2 w-full accent-emerald-400" />}
          {elapsed !== null && <p className="text-zinc-400">Elapsed since request: {Math.floor(elapsed / 60)}m {elapsed % 60}s</p>}
          {scan?.startedAt && <p className="text-zinc-400">Windows scan started: {time(scan.startedAt)}</p>}
          {scan?.endedAt && <p className="text-zinc-400">Windows scan ended: {time(scan.endedAt)}</p>}
          {scan?.id && <p className="break-all text-zinc-500">Request {scan.id}</p>}
        </div>
        {scan && <p aria-live="polite" className="text-xs text-zinc-300">
          {requested[scan.state]} {scan.reason}
          {scan.command === 'failed' && ' The scan command did not report success. To start it directly, use Windows Security > Virus & threat protection > Scan options.'}
          {scan.endRecordId && <> Event {scan.endRecordId} · {time(scan.endedAt)}.</>}
        </p>}
      </div>
      {error && <p role="status" className="text-xs text-amber-300">{error}</p>}
      {!protection && !checking && <p className="text-xs text-amber-300">Protection status could not be checked.</p>}
      {protection && (
        <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2 xl:grid-cols-3">
          {[
            ['Mode', protection.mode],
            ['Antivirus', state(protection.antivirus)],
            ['Real-time protection', state(protection.realTime)],
            ['Tamper protection', state(protection.tamperProtection)],
            ['Definitions', protection.signaturesOutOfDate === null ? 'Unknown' : protection.signaturesOutOfDate ? 'Out of date' : 'Current'],
            ['Definition version', protection.definitionVersion || 'Unknown'],
            ['Definitions updated', time(protection.definitionsUpdatedAt)],
            ['Last quick scan completed', time(protection.quickScanEndedAt)],
            ['Last full scan completed', time(protection.fullScanEndedAt)]
          ].map(([label, value]) => <div key={label}><dt className="text-zinc-400">{label}</dt><dd className="break-words text-zinc-100">{value}</dd></div>)}
        </dl>
      )}
      {!!gaps.length && <p className="text-xs text-amber-300">Limited visibility: {gaps.join(', ')}. Missing records do not mean nothing happened.</p>}
      {data && <DefenderRemovalReview items={data.reviewItems || []} coverage={coverage?.detections} />}
      <details className="border-t border-zinc-800 pt-4">
        <summary className="cursor-pointer text-xs font-semibold text-zinc-100"><Clock3 className="mr-2 inline-block" size={14} /> Incident timeline</summary>
        <div className="mt-3 space-y-2">
          <label className="flex flex-wrap items-center gap-2 text-xs">
            Source
            <select value={filter} onChange={event => setFilter(event.target.value)}
              className="min-h-9 max-w-full rounded-md border border-zinc-700 bg-zinc-950 px-2 text-zinc-200">
              <option value="all">All</option>
              <option value="defender">Defender</option>
              <option value="kevin_audit">Configuration audit</option>
              <option value="zero_breach">Zero Breach</option>
              <option value="hayabusa">Hayabusa</option>
            </select>
          </label>
          <p className="text-xs text-zinc-400">Recent Windows records and Kevin checks from this session.</p>
          {!timeline.length && <p className="text-xs text-zinc-400">No records returned for this view.</p>}
          <ul className="divide-y divide-zinc-800">
            {timeline.map(row => <li key={row.id} className="grid grid-cols-1 gap-1 py-2 text-xs sm:grid-cols-[1fr_auto]">
              <div className="min-w-0 break-words">
                <p className="font-semibold text-zinc-100">{labels[row.status]}{row.mode === 'quick' || row.mode === 'full' ? ` (${row.mode})` : ''}</p>
                <p className="text-zinc-400">{sources[row.source]}{row.threatId ? ` · Threat ${row.threatId}` : ''}{row.gaps != null ? ` · ${row.gaps} gaps` : ''}</p>
              </div>
              <time dateTime={row.at} className="text-zinc-400">{time(row.at)}</time>
            </li>)}
          </ul>
        </div>
      </details>
    </section>
  );
}
