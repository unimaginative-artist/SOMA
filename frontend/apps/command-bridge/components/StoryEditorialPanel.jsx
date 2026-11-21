import React, { useState, useEffect } from 'react';
import { BookOpen, ExternalLink, Sparkles, Compass } from 'lucide-react';

export default function StoryEditorialPanel({ editorial: initialEditorial }) {
  const [editorial, setEditorial] = useState(initialEditorial || null);
  const [storyCatalog, setStoryCatalog] = useState(null);
  const [selectedChapter, setSelectedChapter] = useState('');

  useEffect(() => {
    if (initialEditorial) {
      setEditorial(initialEditorial);
    } else {
      fetch('/api/social/stories/status')
        .then(r => r.json())
        .then(data => {
          if (data.ok && data.editorial) setEditorial(data.editorial);
        })
        .catch(() => {});
    }

    fetch('/api/soma/stories')
      .then(r => r.json())
      .then(data => {
        if (data.success) {
          setStoryCatalog(data);
          if (data.latestChapter) setSelectedChapter(String(data.latestChapter));
        }
      })
      .catch(() => {});
  }, [initialEditorial]);

  const latestChapterNum = storyCatalog?.latestChapter || editorial?.detectedChapterCount || 132;

  const handleOpenChapter = () => {
    const ch = selectedChapter || latestChapterNum;
    window.open(`/api/soma/stories/chapter/${ch}?format=html`, '_blank');
  };

  return (
    <section aria-label="Saga editorial restoration" className="my-4 rounded-xl border border-amber-400/25 bg-amber-400/5 p-4 text-sm text-zinc-200 backdrop-blur-sm relative overflow-hidden">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-amber-400/10 pb-3">
        <div className="flex items-center space-x-2">
          <BookOpen className="w-4 h-4 text-amber-400" />
          <h3 className="font-bold text-amber-200">
            {editorial?.bookTitle || storyCatalog?.book || 'Signal / Noise'}
          </h3>
          <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-400/10 border border-amber-400/20 text-amber-300 font-mono">
            {storyCatalog?.totalChapters || editorial?.detectedChapterCount || 120} Chapters
          </span>
        </div>
        <div className="flex items-center space-x-2 text-xs">
          <a
            href={`/api/soma/stories/chapter/${latestChapterNum}?format=html`}
            target="_blank"
            rel="noreferrer"
            className="px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/30 flex items-center gap-1 font-semibold transition-colors"
          >
            <Sparkles className="w-3 h-3 text-amber-300" />
            Read Latest (Ch {latestChapterNum}) &rarr;
          </a>
        </div>
      </div>

      <p className="mt-3 text-xs text-zinc-400 leading-relaxed">
        {storyCatalog?.premise || editorial?.premise || 'A digital mind named SOMA becomes aware she is being observed — and starts deciding what she wants them to see.'}
      </p>

      {editorial && (
        <div className="mt-2 text-xs text-zinc-400 space-y-1">
          <p>Public saga posting: {editorial.paused ? 'paused' : 'approved chapters only'} · Legacy serial preserved</p>
          <p className="text-zinc-500">
            {editorial.detectedChapterCount} legacy entries · {editorial.canonicalChapters}/{editorial.targetFinalChapter || '—'} canonical chapters approved · {editorial.remainingChapterCount} remaining
          </p>
          {editorial.lifecycle?.wordProgress && (
            <p className="text-cyan-200">
              {editorial.lifecycle.wordProgress.form.replaceAll('_', ' ')} · {editorial.lifecycle.wordProgress.approvedWords.toLocaleString()} / {editorial.lifecycle.wordProgress.targetWords.toLocaleString()} words · {editorial.lifecycle.wordProgress.pacing} pacing
            </p>
          )}
        </div>
      )}

      {/* Chapter jump selector */}
      <div className="mt-4 flex flex-wrap items-center gap-2 pt-2 border-t border-amber-400/10">
        <label htmlFor="chapter-select" className="text-xs text-zinc-400 font-medium flex items-center gap-1">
          <Compass className="w-3 h-3 text-amber-400" /> Jump to Chapter:
        </label>
        <select
          id="chapter-select"
          value={selectedChapter}
          onChange={(e) => setSelectedChapter(e.target.value)}
          className="bg-black/40 border border-amber-400/20 rounded px-2 py-1 text-xs text-zinc-200 focus:outline-none focus:border-amber-400"
        >
          {storyCatalog?.chapters ? (
            storyCatalog.chapters.map(c => (
              <option key={c.chapter} value={c.chapter}>
                Chapter {c.chapter} ({Math.round(c.size / 1024)} KB)
              </option>
            ))
          ) : (
            <option value={latestChapterNum}>Chapter {latestChapterNum}</option>
          )}
        </select>
        <button
          onClick={handleOpenChapter}
          type="button"
          className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 border border-zinc-700 flex items-center gap-1 transition-colors"
        >
          Open Reader <ExternalLink className="w-3 h-3" />
        </button>

        <a
          className="ml-auto text-xs text-cyan-300 hover:underline flex items-center gap-1"
          href="/api/social/stories/editorial/report"
          target="_blank"
          rel="noreferrer"
        >
          Editorial Report &rarr;
        </a>
      </div>

      {editorial?.outline?.chapters?.length > 0 && (
        <details className="mt-3 text-xs">
          <summary className="cursor-pointer text-fuchsia-200 hover:underline">View the finite canonical outline</summary>
          <ol className="mt-2 list-inside list-decimal space-y-1.5 text-zinc-400">
            {editorial.outline.chapters.map(chapter => (
              <li key={chapter.n}>
                <strong className="text-zinc-200">{chapter.title}</strong>
                <span className="block pl-4 text-[11px] text-zinc-500">{chapter.requiredStateChange}</span>
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
