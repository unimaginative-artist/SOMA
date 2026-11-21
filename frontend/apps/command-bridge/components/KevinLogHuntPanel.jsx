import React, { useCallback, useEffect, useState } from 'react';
import { ScanLine } from 'lucide-react';

const button = 'inline-flex min-h-9 items-center gap-2 rounded-md border border-zinc-700 px-3 py-2 text-xs font-semibold text-zinc-100 hover:bg-zinc-800 disabled:opacity-50';
const verdict = {
  matches_need_review: 'Rule matches need review',
  incomplete: 'No rule matches; coverage incomplete',
  no_rule_matches: 'No matches for these three rules in the available records'
};

export default function KevinLogHuntPanel({ request, onFinished, onRunningChange, otherScanRunning }) {
  const [run, setRun] = useState(null);
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const refresh = useCallback(async () => {
    try { setRun(await request('log-hunt')); setError(''); }
    catch (error) { setError(error.message); }
  }, [request]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (run?.state !== 'running') return;
    const timer = setInterval(refresh, 2500);
    return () => clearInterval(timer);
  }, [run?.state, refresh]);
  useEffect(() => { if (run?.finishedAt) onFinished(run.finishedAt); }, [run?.finishedAt, onFinished]);
  const running = starting || run?.state === 'running';
  useEffect(() => { onRunningChange(running); }, [running, onRunningChange]);
  async function start() {
    setStarting(true);
    setError('');
    try {
      setRun(await request('log-hunt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ consent }) }));
      setConsent(false);
    } catch (error) { setError(error.message); }
    finally { setStarting(false); }
  }
  const result = run?.result;
  return (
    <section className="space-y-3 py-6" aria-labelledby="kevin-log-hunt">
      <h2 id="kevin-log-hunt" className="flex items-center gap-2 font-semibold text-zinc-100"><ScanLine size={16} /> Event log review</h2>
      <p className="text-xs text-zinc-400">Hayabusa · Last 24 hours · Three rules: security-log clearing, Defender protection disabled, and exclusions added.</p>
      <label className="flex max-w-2xl items-start gap-2 text-xs">
        <input type="checkbox" className="mt-0.5 accent-emerald-500" checked={consent}
          onChange={event => setConsent(event.target.checked)} disabled={!run?.ready || running || otherScanRunning} />
        Allow read-only checks of these event IDs in the Security and Defender logs. No uploads or changes to Windows.
      </label>
      <button type="button" className={button} onClick={start} disabled={!run?.ready || !consent || running || otherScanRunning}>
        <ScanLine size={15} /> {running ? 'Reviewing...' : 'Review event logs'}
      </button>
      <div aria-live="polite" className="space-y-2 text-xs">
        {error && <p className="text-amber-300">{error}</p>}
        {run && !run.ready && <p className="text-amber-300">The pinned log-analysis provider is not installed.</p>}
        {run?.state === 'failed' && <p className="text-amber-300">{run.error}. No verdict was produced.</p>}
        {result && <>
          <p className="font-semibold text-zinc-100">{verdict[result.status]}</p>
          <p>{result.eventsRead} selected events read · {result.ruleCount} rules · Hayabusa {result.version}</p>
          <p className="text-zinc-400">{new Date(result.from).toLocaleString()} to {new Date(result.to).toLocaleString()}</p>
          <ul className="space-y-1">
            {result.coverage.map(check => <li key={check.channel} className={check.status === 'checked' ? 'text-zinc-400' : 'text-amber-300'}>
              {check.channel === 'Security' ? 'Security' : 'Defender'}: {check.status === 'checked' ? 'checked' : check.status === 'partial' ? 'record limit reached' : 'could not read'} · {check.count} selected records
            </li>)}
          </ul>
          <ul className="divide-y divide-zinc-800">
            {result.matches.map(match => <li key={match.id} className="space-y-1 py-3">
              <p className="font-semibold text-zinc-100">{match.title} · {match.severity}</p>
              <p>{new Date(match.at).toLocaleString()} · Event {match.eventId} · Record {match.recordId}</p>
              <a className="break-words text-cyan-300 underline" href={match.ruleSource} target="_blank" rel="noreferrer">Rule by {match.author}</a>
            </li>)}
          </ul>
          <p className="text-zinc-400">Administrative changes can match these rules. A match does not establish malware, and no matches do not clear the host.</p>
        </>}
      </div>
    </section>
  );
}
