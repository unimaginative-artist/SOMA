import React, { useEffect, useState } from 'react';
import { FileSearch, Save } from 'lucide-react';

const button = 'inline-flex min-h-9 items-center gap-2 rounded-md border border-zinc-700 px-3 py-2 text-xs font-semibold text-zinc-100 hover:bg-zinc-800 disabled:opacity-50';
const labels = { reference_required: 'No observed reference saved', incomplete: 'File coverage incomplete',
  changes_detected: 'Changes need review', unchanged_in_checked_scope: 'Unchanged in checked scope' };

export default function KevinIntegrityPanel({ request }) {
  const [snapshot, setSnapshot] = useState(null);
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { let mounted = true;
    request('integrity').then(value => { if (mounted) setSnapshot(value); }).catch(value => { if (mounted) setError(value.message); });
    return () => { mounted = false; };
  }, [request]);

  async function act(action) {
    if (action === 'reference' && !window.confirm('Save these observed files as the reference? This does not establish that they are safe. Previous references remain in history.')) return;
    setBusy(true); setError('');
    try {
      const body = action === 'reference' ? { consent, observationId: snapshot.observationId, referenceId: snapshot.referenceId } : { consent: true };
      setSnapshot(await request(`integrity/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
      setConsent(false);
    } catch (value) { setError(value.message); setConsent(false); }
    finally { setBusy(false); }
  }

  return <section className="space-y-3 py-6" aria-labelledby="kevin-file-integrity">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 id="kevin-file-integrity" className="flex items-center gap-2 font-semibold text-zinc-100"><FileSearch size={16} /> File changes</h2>
      <button type="button" className={button} disabled={busy} onClick={() => act('compare')}><FileSearch size={15} />{busy ? 'Checking...' : 'Compare files'}</button>
    </div>
    <div className="space-y-2 text-xs" aria-live="polite">
      {error && <p role="alert" className="text-amber-300">{error}</p>}
      {snapshot && <>
        <p className="font-semibold text-zinc-100">{labels[snapshot.status] || 'File integrity unavailable'}</p>
        <p className="text-zinc-400">{snapshot.rows.length} selected SOMA files · Last compared: {snapshot.observedAt ? new Date(snapshot.observedAt).toLocaleString() : 'not run'}</p>
        <p className="text-amber-300">Observed reference only, not proof of safety. Startup settings and other host files are outside this scope.</p>
        <ul className="max-h-72 space-y-2 overflow-y-auto">
          {snapshot.rows.map(row => <li className="flex flex-wrap justify-between gap-x-3 gap-y-1" key={row.name}>
            <span className="min-w-0 break-all text-zinc-300">{row.name}</span>
            <span className={['changed', 'added', 'removed', 'unreadable'].includes(row.status) ? 'text-amber-300' : 'text-zinc-400'}>{row.status.replaceAll('_', ' ')}{row.reason ? ` (${row.reason})` : ''}</span>
          </li>)}
        </ul>
        <p className="text-zinc-400">{snapshot.referenceCount} saved references · {snapshot.history.length} recent observations</p>
        {snapshot.legacyReference === 'retained_not_imported' && <p className="text-amber-300">Previous rolling baseline retained, not trusted or imported.</p>}
      </>}
    </div>
    <label className="flex items-start gap-2 text-xs"><input type="checkbox" className="mt-0.5 accent-emerald-500" checked={consent}
      onChange={event => setConsent(event.target.checked)} disabled={busy || !snapshot?.canSaveReference} />
      Save this observed state as the reference; retain earlier references.</label>
    <button type="button" className={button} disabled={busy || !consent || !snapshot?.canSaveReference} onClick={() => act('reference')}>
      <Save size={15} />{snapshot?.referenceId ? 'Replace observed reference' : 'Save observed reference'}
    </button>
    {snapshot?.history.length > 0 && <details className="text-xs">
      <summary className="cursor-pointer text-zinc-300">Observation history</summary>
      <ul className="mt-2 max-h-48 space-y-3 overflow-y-auto text-zinc-400">{snapshot.history.map(event => <li key={event.id}>
        <p className="break-all">{new Date(event.at).toLocaleString()} · {event.id}</p>
        <p className="break-words">{event.changes.length ? event.changes.map(row => `${row.name}: ${row.status.replaceAll('_', ' ')}`).join('; ') : 'Unchanged in checked scope'}</p>
      </li>)}</ul>
    </details>}
  </section>;
}
