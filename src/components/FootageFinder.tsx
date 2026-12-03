"use client";
// Find footage online for a story cut: AI plans searches from the script + notes → YouTube / Internet Archive
// results → the user ticks videos → background downloads into the Video Library → added to the story cut.
import { useEffect, useMemo, useRef, useState } from "react";
import { DOWNLOAD_QUALITIES, footageKey, formatDuration, type DownloadView, type FootageCandidate, type YtdlpStatusView } from "@/lib/library";
import { libraryApi, useDownloads, useLibrary } from "@/lib/client/library";
import type { Workspace } from "@/lib/client/useWorkspace";
import type { ID, Project, StoryCut } from "@/lib/types";
import type { StoryJobView } from "@/lib/storyCut";
import { Dropdown } from "./Dropdown";
import { Modal, useStudio } from "./studio";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface SearchRow { key: string; query: string; why: string; results: FootageCandidate[] | null; loading: boolean; error: string }
interface Options { youtube: boolean; archive: boolean; ccOnly: boolean; maxLen: number; quality: number }
const DEFAULTS: Options = { youtube: true, archive: true, ccOnly: false, maxLen: 0, quality: 1080 };
const OPTIONS_KEY = "wonderboy.footageOptions";
type SearchOptions = Pick<Options, "youtube" | "archive" | "ccOnly">;

function loadOptions(): Options {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(OPTIONS_KEY) ?? "{}") }; } catch { return DEFAULTS; }
}

const LICENSE_CHIP: Record<FootageCandidate["license"], { label: string; ok: boolean; hint: string }> = {
  cc: { label: "Creative Commons", ok: true, hint: "Reuse allowed; give credit. Check it isn't non-commercial." },
  "public-domain": { label: "Public domain", ok: true, hint: "Free to use, including on a monetized channel." },
  copyrighted: { label: "Owner's licence", ok: false, hint: "Standard YouTube licence: the owner keeps the rights. Likely to get a Content ID claim on a monetized channel." },
  unknown: { label: "Licence not stated", ok: false, hint: "Check the page for the rights before you use it." },
};
const QUALITY_LABEL: Record<number, string> = { 720: "720p (small, fast)", 1080: "1080p (matches the render)", 1440: "1440p", 2160: "2160p / 4K (big, slow to scan)" };
const MAX_LEN = [{ value: 0, label: "Any length" }, { value: 600, label: "Up to 10 min" }, { value: 1800, label: "Up to 30 min" }, { value: 7200, label: "Up to 2 hours" }];

/* --------------------------------------------------------------- the panel */

/** `dl` comes from the Story Cuts view, which also adds finished downloads to their story (useDownloadImports). */
export function FootageFinder({ cut, dl, job, onFind, onCancel }: {
  cut: StoryCut;
  dl: ReturnType<typeof useDownloads>;
  job?: StoryJobView;
  onFind: (options: SearchOptions) => Promise<void>;
  onCancel: (jobId: ID) => Promise<void>;
}) {
  const { ws, project, notify } = useStudio();
  const lib = useLibrary();
  const [opts, setOpts] = useState<Options>(DEFAULTS);
  const [rows, setRows] = useState<SearchRow[]>([]);
  const [dismissedRows, setDismissedRows] = useState<Set<string>>(new Set());
  const [links, setLinks] = useState<string[]>([]);
  const [chosen, setChosen] = useState<Map<string, FootageCandidate>>(new Map());
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const [planNote, setPlanNote] = useState("");
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const lastSyncedJob = useRef("");
  const lastCutId = useRef(cut.id);

  useEffect(() => { setOpts(loadOptions()); }, []);
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(`wonderboy.dismissedFootageSearches.${project.id}`) ?? "[]");
      if (Array.isArray(saved)) setDismissedRows(new Set(saved.filter((key): key is string => typeof key === "string")));
    } catch { /* private window or invalid local data */ }
  }, [project.id]);
  useEffect(() => {
    if (lastCutId.current === cut.id) return;
    lastCutId.current = cut.id;
    lastSyncedJob.current = "";
    setRows([]);
    setLinks([]);
    setChosen(new Map());
    setPreviewId(null);
    setPlanNote("");
  }, [cut.id]);
  useEffect(() => {
    if (!job) return;
    const snapshot = JSON.stringify([job.id, job.status, job.footageSearches, job.footageLinks, job.footageBy]);
    if (snapshot === lastSyncedJob.current) return;
    lastSyncedJob.current = snapshot;
    setRows((job.footageSearches ?? []).map((search, i) => ({
      key: `${job.id}-${i}`,
      query: search.query,
      why: search.why,
      results: search.status === "succeeded" || (search.status === "failed" && search.results.length > 0) ? search.results : null,
      loading: search.status === "queued" || search.status === "running",
      error: search.error ?? "",
    })).filter(row => !dismissedRows.has(row.key)));
    setLinks(job.footageLinks ?? []);
    setChosen(new Map((job.footageLinks ?? []).map(url => [`link:${url}`, linkCandidate(url)])));
    setPlanNote(job.footageBy ? `Searches by ${job.footageBy}. Edit any search and press Search again.` : "");
  }, [job, dismissedRows]);
  useEffect(() => {
    setRows(current => current.filter(row => !dismissedRows.has(row.key)));
  }, [dismissedRows]);
  const setOpt = (patch: Partial<Options>) => setOpts(o => {
    const next = { ...o, ...patch };
    try { localStorage.setItem(OPTIONS_KEY, JSON.stringify(next)); } catch { /* private window */ }
    return next;
  });

  const inLibrary = useMemo(() => new Set((lib.data?.videos ?? []).filter(v => v.source.url).map(v => footageKey(v.source.url))), [lib.data]);
  const cutDownloads = dl.downloads.filter(d => d.projectId === project.id && d.cutId === cut.id).slice(0, 12);
  const searching = planning || job?.status === "running";
  const searchDuration = job ? Math.max(0, Math.floor(((job.finishedAt ? new Date(job.finishedAt).getTime() : Date.now()) - new Date(job.createdAt).getTime()) / 1000)) : 0;
  const searchTime = searchDuration < 60 ? `${searchDuration}s` : `${Math.floor(searchDuration / 60)}m ${searchDuration % 60}s`;
  const editNotes = (notes: string) => ws.mutate(d => { const c = d.storyCuts.find(x => x.id === cut.id); if (c) c.footageNotes = notes; });

  async function searchRow(key: string, query: string) {
    setRows(rs => rs.map(r => (r.key === key ? { ...r, query, loading: true, error: "" } : r)));
    try {
      const r = await libraryApi.search({ query, youtube: opts.youtube, archive: opts.archive, ccOnly: opts.ccOnly, limit: 8 });
      setRows(rs => rs.map(x => (x.key === key ? { ...x, results: r.results, loading: false, error: r.errors.join(" ") } : x)));
    } catch (e) {
      setRows(rs => rs.map(x => (x.key === key ? { ...x, loading: false, error: errText(e) } : x)));
    }
  }

  async function plan() {
    if (!opts.youtube && !opts.archive) { alert("Choose YouTube and/or the Internet Archive."); return; }
    setPlanning(true);
    setPlanNote("");
    try {
      await onFind({ youtube: opts.youtube, archive: opts.archive, ccOnly: opts.ccOnly });
    } catch (e) {
      alert(errText(e));
    } finally {
      setPlanning(false);
    }
  }

  function toggle(c: FootageCandidate) {
    setChosen(m => {
      const next = new Map(m);
      if (next.has(c.id)) next.delete(c.id); else next.set(c.id, c);
      return next;
    });
  }

  function removeRow(row: SearchRow) {
    const count = row.results?.length ?? 0;
    if (!confirm(`Remove this search${count ? ` and its ${count} results` : ""}?`)) return;
    const nextDismissed = new Set(dismissedRows);
    nextDismissed.add(row.key);
    setDismissedRows(nextDismissed);
    try {
      localStorage.setItem(`wonderboy.dismissedFootageSearches.${project.id}`, JSON.stringify([...nextDismissed].slice(-200)));
    } catch { /* private window */ }
    setRows(current => current.filter(item => item.key !== row.key));
    setChosen(current => {
      const next = new Map(current);
      for (const result of row.results ?? []) next.delete(result.id);
      return next;
    });
    if (row.results?.some(result => result.id === previewId)) setPreviewId(null);
  }

  async function download() {
    const items = [...chosen.values()];
    if (!items.length) return;
    const risky = items.filter(c => !LICENSE_CHIP[c.license].ok).length;
    if (risky && !confirm(`${risky} of these ${items.length} videos ${risky === 1 ? "isn't" : "aren't"} marked Creative Commons or public domain. On a monetized channel they can get Content ID claims. Download anyway?`)) return;
    setStarting(true);
    try {
      const col = await libraryApi.ensureCollection(cut.title || "Story footage");
      await libraryApi.startDownloads({
        items: items.map(c => ({ url: c.url, title: c.title, thumb: c.thumb, author: c.author, license: c.license, query: c.query })),
        maxHeight: opts.quality, collectionId: col.id, projectId: project.id, cutId: cut.id,
      });
      setChosen(new Map());
      notify(`Downloading ${items.length} video${items.length === 1 ? "" : "s"} into the Video Library (collection “${col.name}”). They join this story when done.`);
      await dl.refresh();
    } catch (e) {
      alert(errText(e));
    } finally {
      setStarting(false);
    }
  }

  const shown = (list: FootageCandidate[]) => list.filter(c => !opts.maxLen || !c.duration || c.duration <= opts.maxLen);

  return (
    <div className="footage-finder">
      <h4>Download whole videos to use as your footage <small className="muted">· optional</small></h4>
      <p className="muted small">
        The AI reads your script and notes, then searches YouTube and the Internet Archive (free public-domain films). You choose what to download.
        Downloads go to the Video Library and into this story; then press “Find clips for my script”.
      </p>
      <YtdlpSetup status={dl.ytdlp} onChange={dl.setYtdlp} />

      <label>FOOTAGE NOTES
        <textarea className="field textarea-small" value={cut.footageNotes} onChange={e => editNotes(e.target.value)}
          placeholder={"What to look for: film names, styles, places, or links (one per line). For example:\nNosferatu 1922 full movie\nfoggy castle at night drone\nhttps://www.youtube.com/watch?v=…"} />
      </label>

      <div className="footage-options">
        <label className="check inline"><input type="checkbox" checked={opts.youtube} onChange={e => setOpt({ youtube: e.target.checked })} /><span>YouTube</span></label>
        <label className="check inline"><input type="checkbox" checked={opts.archive} onChange={e => setOpt({ archive: e.target.checked })} /><span>Internet Archive</span></label>
        <label className="check inline" title="YouTube's own filter: only videos the owner marked as reusable"><input type="checkbox" checked={opts.ccOnly} disabled={!opts.youtube} onChange={e => setOpt({ ccOnly: e.target.checked })} /><span>Creative Commons only <small className="muted">(safer to monetize)</small></span></label>
        <Dropdown ariaLabel="Maximum length" compact value={String(opts.maxLen)} onChange={v => setOpt({ maxLen: Number(v) })} options={MAX_LEN.map(m => ({ value: String(m.value), label: m.label }))} />
      </div>

      <div className="button-row">
        <button className="button primary" disabled={searching || (!cut.script.trim() && !cut.footageNotes.trim())} onClick={() => void plan()}>
          {searching ? "Searching…" : rows.length ? "Plan and search again" : "Find footage for my script"}
        </button>
        <button className="button secondary" disabled={searching} onClick={() => setRows(rs => [...rs, { key: `${Date.now()}`, query: "", why: "your search", results: null, loading: false, error: "" }])}>+ Add a search</button>
      </div>
      {job && (
        <div className="find-progress">
          <div className="button-row">
            <p className="small">
              <span className={`status-pill ${job.status}`}>{job.status === "running" ? job.cancelRequested ? "Cancelling" : "Searching" : job.status === "succeeded" ? "Done" : job.status === "cancelled" ? "Cancelled" : "Failed"}</span>
              {" "}<span className="elapsed">⏱ {searchTime}</span>
              {job.status === "running" && <> · {job.progress ?? "Starting…"}</>}
              {job.status === "succeeded" && job.notes && <> · {job.notes}</>}
            </p>
            {job.status === "running" && <button className="tiny-button" disabled={cancelling || job.cancelRequested} onClick={async () => {
              setCancelling(true);
              try { await onCancel(job.id); } finally { setCancelling(false); }
            }}>{cancelling || job.cancelRequested ? "Cancelling…" : "Cancel search"}</button>}
          </div>
          {(job.status === "failed" || job.status === "cancelled") && job.error && <p className="small error-text">{job.error}</p>}
        </div>
      )}
      {planNote && <p className="muted small">{planNote}</p>}

      {links.length > 0 && (
        <div className="footage-row">
          <span className="field-label">LINKS FROM YOUR NOTES</span>
          {links.map(u => {
            const c = linkCandidate(u);
            return (
              <label key={u} className="check">
                <input type="checkbox" checked={chosen.has(c.id)} disabled={searching} onChange={() => toggle(c)} />
                <span className="footage-link">{u}{inLibrary.has(footageKey(u)) && <small className="muted"> · already in your library</small>}</span>
              </label>
            );
          })}
        </div>
      )}

      {rows.map(r => (
        <div key={r.key} className="footage-row">
          <form className="footage-query" onSubmit={e => { e.preventDefault(); if (r.query.trim()) void searchRow(r.key, r.query.trim()); }}>
            <input className="field" value={r.query} placeholder="e.g. abandoned house at night 4k" aria-label="Search" disabled={searching}
              onChange={e => setRows(rs => rs.map(x => (x.key === r.key ? { ...x, query: e.target.value } : x)))} />
            <button className="button secondary" type="submit" disabled={searching || r.loading || !r.query.trim()}>{r.loading ? "Searching…" : "Search"}</button>
            <button className="tiny-button" type="button" disabled={searching} onClick={() => removeRow(r)}>Remove</button>
          </form>
          {r.why && <small className="muted">For: {r.why}</small>}
          {r.error && <p className="error-text">{r.error}</p>}
          {r.results && (shown(r.results).length === 0
            ? <p className="muted small">Nothing found{r.results.length ? " within the length limit" : ""}. Try other words.</p>
            : <div className="footage-grid">
                {shown(r.results).map(c => renderCandidate(c))}
              </div>)}
        </div>
      ))}

      {(chosen.size > 0 || rows.some(r => r.results?.length)) && (
        <div className="footage-download">
          <label>QUALITY
            <Dropdown value={String(opts.quality)} onChange={v => setOpt({ quality: Number(v) })} options={DOWNLOAD_QUALITIES.map(q => ({ value: String(q), label: QUALITY_LABEL[q] }))} />
          </label>
          <button className="button primary" disabled={!chosen.size || starting || searching} onClick={() => void download()}>
            {starting ? "Starting…" : `Download ${chosen.size || ""} video${chosen.size === 1 ? "" : "s"}`}
          </button>
          {chosen.size > 0 && <button className="tiny-button" onClick={() => setChosen(new Map())}>Clear choice</button>}
          {opts.quality > 1080 && <small className="muted">Videos render at 1080p. 4K files are about 4× bigger and take longer to scan on this laptop.</small>}
        </div>
      )}

      {cutDownloads.length > 0 && <DownloadList downloads={cutDownloads} onChange={() => void dl.refresh()} />}
    </div>
  );

  function renderCandidate(c: FootageCandidate) {
    const lic = LICENSE_CHIP[c.license];
    const have = inLibrary.has(footageKey(c.url));
    const playerUrl = footagePlayerUrl(c);
    const previewing = previewId === c.id;
    return (
      <div key={c.id} className={`footage-card${chosen.has(c.id) ? " selected" : ""}`}>
        <button type="button" className="footage-pick" disabled={searching} onClick={() => toggle(c)} title={chosen.has(c.id) ? "Chosen: click to unselect" : "Click to choose"}>
          <span className="vlib-thumb">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="asset-preview" src={c.thumb} alt="" loading="lazy" referrerPolicy="no-referrer" />
            {c.duration > 0 && <span className="vlib-duration">{formatDuration(c.duration)}</span>}
            {chosen.has(c.id) && <span className="footage-tick">✓</span>}
          </span>
          <span className="footage-body">
            <strong title={c.title}>{c.title}</strong>
            <small>{c.source === "youtube" ? "YouTube" : "Internet Archive"}{c.author ? ` · ${c.author}` : ""}{c.views ? ` · ${compact(c.views)} ${c.source === "youtube" ? "views" : "downloads"}` : ""}</small>
            <span className="chip-row">
              <span className={`chip static${lic.ok ? " on" : " warn"}`} title={lic.hint}>{lic.label}</span>
              {have && <span className="chip static on">In library</span>}
            </span>
          </span>
        </button>
        {previewing && playerUrl && (
          <div className="footage-player">
            <iframe
              src={playerUrl}
              title={`Preview: ${c.title}`}
              loading="lazy"
              referrerPolicy="strict-origin-when-cross-origin"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
              allowFullScreen
            />
          </div>
        )}
        {playerUrl && <button className="tiny-button footage-open" type="button" onClick={() => setPreviewId(previewing ? null : c.id)}>{previewing ? "Close preview" : "Play here"}</button>}
      </div>
    );
  }
}

function linkCandidate(url: string): FootageCandidate {
  return { id: `link:${url}`, source: /archive\.org/.test(url) ? "archive" : "youtube", url, title: url, author: "", duration: 0, thumb: "", views: 0, license: "unknown", query: "" };
}

function footagePlayerUrl(candidate: FootageCandidate): string | null {
  let id = candidate.id.startsWith(candidate.source === "youtube" ? "yt:" : "ia:")
    ? candidate.id.slice(3)
    : "";
  if (!id) {
    try {
      const url = new URL(candidate.url);
      if (candidate.source === "youtube" && ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"].includes(url.hostname)) {
        id = url.hostname === "youtu.be" ? url.pathname.split("/").filter(Boolean)[0] ?? "" : url.searchParams.get("v") ?? url.pathname.split("/").filter(Boolean).at(-1) ?? "";
      } else if (candidate.source === "archive" && ["archive.org", "www.archive.org"].includes(url.hostname)) {
        const parts = url.pathname.split("/").filter(Boolean);
        id = parts[0] === "details" ? parts[1] ?? "" : "";
      }
    } catch {
      return null;
    }
  }
  if (candidate.source === "youtube" && /^[A-Za-z0-9_-]{6,20}$/.test(id)) return `https://www.youtube-nocookie.com/embed/${id}?rel=0`;
  if (candidate.source === "archive" && /^[A-Za-z0-9._-]{1,120}$/.test(id)) return `https://archive.org/embed/${encodeURIComponent(id)}`;
  return null;
}

const compact = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n));

/* ------------------------------------------------------------ shared parts */

export function YtdlpSetup({ status, onChange }: { status: YtdlpStatusView | null; onChange: (s: YtdlpStatusView) => void }) {
  const [busy, setBusy] = useState(false);
  if (!status || (status.ok && !status.message)) return null;
  return (
    <div className="setup-note">
      <strong>{status.ok ? "yt-dlp update" : "One-time setup: yt-dlp"}</strong>
      <p>{status.message} yt-dlp is the free, open-source downloader Wonderboy uses for YouTube and the Internet Archive. The button downloads the latest official version from github.com/yt-dlp into Wonderboy&apos;s data folder (it needs python3, which you have).</p>
      <button className="button secondary" disabled={busy} onClick={async () => {
        setBusy(true);
        try { onChange(await libraryApi.installYtdlp()); } catch (e) { alert(errText(e)); } finally { setBusy(false); }
      }}>{busy ? "Installing…" : status.installed && status.managed ? "Update yt-dlp" : "Install latest yt-dlp"}</button>
    </div>
  );
}

const STATUS_LABEL: Record<DownloadView["status"], string> = { queued: "waiting", running: "downloading", succeeded: "done", failed: "failed", cancelled: "cancelled" };

export function DownloadList({ downloads, onChange }: { downloads: DownloadView[]; onChange: () => void }) {
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { alert(errText(e)); } onChange(); };
  return (
    <div className="download-list">
      <span className="field-label">DOWNLOADS</span>
      {downloads.map(d => (
        <div key={d.id} className="download-row">
          {d.thumb
            // eslint-disable-next-line @next/next/no-img-element
            ? <img src={d.thumb} alt="" loading="lazy" referrerPolicy="no-referrer" />
            : <span className="download-thumb">▷</span>}
          <span className="download-info">
            <b title={d.title}>{d.title}</b>
            <small>
              <span className={`status-pill ${d.status === "succeeded" ? "succeeded" : d.status === "failed" ? "failed" : d.status === "running" || d.status === "queued" ? "running" : ""}`}>{STATUS_LABEL[d.status]}</span>
              {" "}{d.progress ?? (d.status === "succeeded" ? `in the Video Library · up to ${d.maxHeight}p` : d.error ?? "")}
            </small>
            {d.status === "running" && d.fraction !== null && <span className="vlib-bar"><span style={{ width: `${Math.round(d.fraction * 100)}%` }} /></span>}
          </span>
          {(d.status === "running" || d.status === "queued") && <button className="tiny-button" onClick={() => void act(() => libraryApi.cancelDownload(d.id))}>Cancel</button>}
          {(d.status === "failed" || d.status === "cancelled") && <button className="tiny-button" onClick={() => void act(() => libraryApi.retryDownload(d.id))}>Retry</button>}
        </div>
      ))}
    </div>
  );
}

/** Video Library: paste links → download (no story cut). */
export function LinkDownloader({ collections, defaultCollection, onClose, onStarted }: {
  collections: { id: ID; name: string }[]; defaultCollection: string; onClose: () => void; onStarted: () => void;
}) {
  const [text, setText] = useState("");
  const [quality, setQuality] = useState(1080);
  const [col, setCol] = useState(defaultCollection);
  const [busy, setBusy] = useState(false);
  const urls = [...new Set([...text.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map(m => m[0]))];
  return (
    <Modal title="Download videos from links" onClose={onClose}>
      <p className="muted small">YouTube, Internet Archive and most video sites yt-dlp supports. You&apos;re responsible for the rights: on a monetized channel use your own, Creative Commons or public-domain videos.</p>
      <label>LINKS (ONE PER LINE)<textarea className="field" rows={5} value={text} onChange={e => setText(e.target.value)} placeholder="https://www.youtube.com/watch?v=…" /></label>
      <div className="form-grid">
        <label>QUALITY<Dropdown value={String(quality)} onChange={v => setQuality(Number(v))} options={DOWNLOAD_QUALITIES.map(q => ({ value: String(q), label: QUALITY_LABEL[q] }))} /></label>
        <label>COLLECTION<Dropdown value={col} onChange={setCol} options={[{ value: "", label: "Unsorted" }, ...collections.map(c => ({ value: c.id, label: c.name }))]} /></label>
      </div>
      <div className="button-row modal-actions">
        <button className="button primary" disabled={!urls.length || busy} onClick={async () => {
          setBusy(true);
          try {
            await libraryApi.startDownloads({ items: urls.map(url => ({ url })), maxHeight: quality, collectionId: col || null });
            onStarted();
            onClose();
          } catch (e) { alert(errText(e)); } finally { setBusy(false); }
        }}>{busy ? "Starting…" : `Download ${urls.length || ""} video${urls.length === 1 ? "" : "s"}`}</button>
        <button className="button secondary" onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}

/**
 * Adds finished downloads to the story cut that asked for them, once (tracked in importedGenerationIds).
 * Call it where the project is open and downloads are polled.
 */
export function useDownloadImports(ws: Workspace, project: Project, downloads: DownloadView[], notify: (m: string) => void) {
  const importing = useRef(new Set<string>());
  useEffect(() => {
    const ready = downloads.filter(d => d.status === "succeeded" && d.videoId && d.projectId === project.id && !project.importedGenerationIds.includes(d.id) && !importing.current.has(d.id));
    for (const d of ready) {
      importing.current.add(d.id);
      const markDone = (draft: Project) => { if (!draft.importedGenerationIds.includes(d.id)) draft.importedGenerationIds.push(d.id); };
      ws.importFromLibrary([d.videoId!], (draft, assets) => {
        const c = draft.storyCuts.find(x => x.id === d.cutId);
        if (c) for (const a of assets) if (!c.sources.some(s => s.assetId === a.id)) c.sources.push({ assetId: a.id, start: null, end: null });
        markDone(draft);
      }, `Downloaded “${d.title}” into the story`).catch(e => {
        // The video was deleted from the library before it could be added: don't try again.
        ws.mutate(markDone);
        notify(`Couldn't add “${d.title}” to the story: ${errText(e)}`);
      });
    }
  }, [downloads, project, ws, notify]);
}
