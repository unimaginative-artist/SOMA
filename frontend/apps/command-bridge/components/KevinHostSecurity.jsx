import React, { useCallback, useEffect, useState } from 'react';
import { ScanLine, ShieldCheck } from 'lucide-react';
import KevinDefenderPanel from './KevinDefenderPanel';
import KevinLogHuntPanel from './KevinLogHuntPanel';
import KevinIntegrityPanel from './KevinIntegrityPanel';

const endpoint = '/api/kevin/security';
const button = 'inline-flex min-h-9 items-center gap-2 rounded-md border border-zinc-700 px-3 py-2 text-xs font-semibold text-zinc-100 hover:bg-zinc-800 disabled:opacity-50';
const verdict = {
  indicators_found: 'Known indicator matches need review',
  incomplete: 'No actionable matches; coverage incomplete',
  no_actionable_matches: 'No actionable matches in checked scope',
};

async function request(route, options) {
  const response = await fetch(`${endpoint}/${route}`, { cache: 'no-store', ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || (data.reason === 'already_running' ? 'A scan is already running.' : 'This diagnostic is unavailable.'));
  return data;
}

export default function KevinHostSecurity() {
  const [scan, setScan] = useState(null);
  const [mode, setMode] = useState('default');
  const [consent, setConsent] = useState(false);
  const [starting, setStarting] = useState(false);
  const [auditBusy, setAuditBusy] = useState(false);
  const [scanError, setScanError] = useState('');
  const [auditError, setAuditError] = useState('');
  const [audit, setAudit] = useState(null);
  const [logHuntFinishedAt, setLogHuntFinishedAt] = useState('');
  const [logHuntRunning, setLogHuntRunning] = useState(false);
  const refresh = useCallback(() => request('spyware').then(setScan).catch(error => setScanError(error.message)), []);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (scan?.state !== 'running') return;
    const timer = setInterval(refresh, 2500);
    return () => clearInterval(timer);
  }, [scan?.state, refresh]);

  async function start() {
    setStarting(true);
    setScanError('');
    try {
      const state = await request('spyware', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consent, mode }) });
      setScan(state);
      setConsent(false);
    } catch (error) { setScanError(error.message); }
    finally { setStarting(false); }
  }

  async function checkConfiguration() {
    setAuditBusy(true);
    setAuditError('');
    try { setAudit(await request('configuration-audit')); }
    catch (error) { setAuditError(error.message); }
    finally { setAuditBusy(false); }
  }

  const running = starting || scan?.state === 'running';
  const result = scan?.result;
  return (
    <div className="mx-auto max-w-4xl divide-y divide-zinc-800 pr-7 text-sm text-zinc-300 sm:pr-0">
      <KevinDefenderPanel request={request} refreshToken={`${scan?.finishedAt || ''}:${audit?.timestamp || ''}:${logHuntFinishedAt}`} spywareRunning={running || logHuntRunning} />
      <KevinLogHuntPanel request={request} onFinished={setLogHuntFinishedAt} onRunningChange={setLogHuntRunning} otherScanRunning={running} />
      <KevinIntegrityPanel request={request} />
      <section className="space-y-4 py-6" aria-labelledby="kevin-spyware">
        <div>
          <h2 className="flex items-center gap-2 font-semibold text-zinc-100" id="kevin-spyware"><ScanLine size={16} /> Spyware scan</h2>
          <p className="mt-1 max-w-2xl text-xs text-zinc-400">This Windows host · Published traces tied to Pegasus, Predator, Graphite, Candiru, and other known spyware. This is not a whole-device or phone all-clear.</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex max-w-full items-center gap-2 text-xs">
            Scope
            <select value={mode} onChange={event => { setMode(event.target.value); setConsent(false); }} disabled={running}
              className="min-h-9 min-w-0 rounded-md border border-zinc-700 bg-zinc-950 px-2 text-zinc-200">
              <option value="default">Standard</option>
              <option value="full">Broader</option>
            </select>
          </label>
          <button type="button" className={button} onClick={start} disabled={!scan?.ready || !consent || running || logHuntRunning}>
            <ScanLine size={15} /> {running ? 'Scanning...' : 'Start spyware scan'}
          </button>
        </div>
        <label className="flex max-w-2xl items-start gap-2 text-xs">
          <input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} disabled={running || !scan?.ready}
            className="mt-0.5 accent-emerald-500" />
          Allow read-only checks of browser records, files, and system records available to this Windows account. No uploads or automatic fixes.
        </label>
        <div aria-live="polite" className="space-y-2 text-xs">
          {scanError && <p className="text-amber-300">{scanError}</p>}
          {scan?.reason && <p className="text-amber-300">{scan.reason}.</p>}
          {scan?.state === 'running' && <p>Checking this host. You can leave this tab and return to the result.</p>}
          {scan?.state === 'failed' && <p className="text-amber-300">{scan.error}. No verdict was produced.</p>}
          {result && <>
            <p className="font-semibold text-zinc-100">{verdict[result.status]}</p>
            <p>{result.checks} checks ran · {result.gaps} gaps · {result.findings} actionable matches · {result.references} references · {result.withdrawn} withdrawn</p>
            {result.coverageIncomplete && <p className="text-amber-300">Missing coverage was not cleared.</p>}
            {result.caveats.map(caveat => <p className="text-amber-300" key={caveat}>{caveat}</p>)}
            {result.findings > 0 && <p>Don’t open or delete matched artifacts. Preserve evidence and seek qualified review; a match does not necessarily establish infection.</p>}
            <p className="text-zinc-400">Zero Breach {result.version}. New or undocumented spyware may not be detected.</p>
          </>}
        </div>
      </section>
      <section className="space-y-3 py-6" aria-labelledby="kevin-config-audit">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 font-semibold text-zinc-100" id="kevin-config-audit"><ShieldCheck size={16} /> Configuration audit</h2>
          <button type="button" className={button} onClick={checkConfiguration} disabled={auditBusy}>
            <ShieldCheck size={15} /> {auditBusy ? 'Checking...' : 'Check configuration'}
          </button>
        </div>
        <div aria-live="polite" className="space-y-2 text-xs">
          {auditError && <p className="text-amber-300">{auditError}</p>}
          {audit && <>
            <p className="font-semibold text-zinc-100">{audit.summary.status === 'incomplete' ? 'Audit incomplete' : audit.summary.passed ? 'No issues in checked scope' : 'Configuration findings'}</p>
            <ul className="space-y-1">
              {Object.entries(audit.coverage).filter(([, check]) => check.status === 'not_checked')
                .map(([id, check]) => <li className="text-amber-300" key={id}>{check.reason}</li>)}
              {audit.findings.map((finding, index) => <li key={index}>{finding.title}{finding.recommendation ? `: ${finding.recommendation}` : ''}</li>)}
            </ul>
          </>}
        </div>
      </section>
    </div>
  );
}
