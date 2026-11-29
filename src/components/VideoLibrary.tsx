"use client";
// Video Library: footage shared by every project, organized in collections with tags, notes and a licence.
import { useEffect, useMemo, useRef, useState } from "react";
import { formatBytes, timeAgo } from "@/lib/projectModel";
import { LICENSES, formatDuration, libraryFileUrl, libraryThumbUrl, licenseById, parseTags, type LibraryCollection, type LibraryVideoView } from "@/lib/library";
import { libraryApi, useDownloads, useLibrary } from "@/lib/client/library";
import type { ID } from "@/lib/types";
import { Dropdown } from "./Dropdown";
import { EmptyState, Modal, useStudio } from "./studio";
import { DownloadList, LinkDownloader, YtdlpSetup } from "./FootageFinder";

type Filter = "all" | "unsorted" | ID; // collection id
type Sort = "newest" | "title" | "longest" | "largest";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const resolution = (v: LibraryVideoView) => (v.height ? (v.height >= 2000 ? "4K" : `${v.height}p`) : "");

function matches(v: LibraryVideoView, q: string) {
  if (!q) return true;
  return [v.title, v.originalName, v.notes, v.source.url, v.source.author, ...v.tags].some(s => s.toLowerCase().includes(q));
}

function sortVideos(list: LibraryVideoView[], sort: Sort) {
  const out = list.slice();
  if (sort === "title") out.sort((a, b) => a.title.localeCompare(b.title));
  if (sort === "longest") out.sort((a, b) => b.duration - a.duration);
  if (sort === "largest") out.sort((a, b) => b.size - a.size);
  return out; // "newest": the server keeps newest first
}

export function VideoLibrary() {
  const { ws, project, notify } = useStudio();
  const lib = useLibrary();
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [license, setLicense] = useState("all");
  const [sort, setSort] = useState<Sort>("newest");
  const [selected, setSelected] = useState<ID[]>([]);
  const [openId, setOpenId] = useState<ID | null>(null);
  const [upload, setUpload] = useState<{ name: string; index: number; total: number; fraction: number } | null>(null);
  const [newCol, setNewCol] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [savingFromProject, setSavingFromProject] = useState(false);
  const [busy, setBusy] = useState(false);
  const [linking, setLinking] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const dl = useDownloads();
  const { reload } = lib;
  const finished = dl.downloads.filter(d => d.status === "succeeded").length;
  useEffect(() => { if (finished) void reload(); }, [finished, reload]); // show new downloads

  const videos = useMemo(() => lib.data?.videos ?? [], [lib.data]);
  const collections = lib.data?.collections ?? [];
  const inProject = useMemo(() => new Set(project.assets.map(a => a.libraryId).filter(Boolean)), [project.assets]);
  const q = query.trim().toLowerCase();
  const list = sortVideos(videos
    .filter(v => filter === "all" || (filter === "unsorted" ? !v.collectionId : v.collectionId === filter))
    .filter(v => license === "all" || v.license === license)
    .filter(v => matches(v, q)), sort);
  const open = videos.find(v => v.id === openId);
  const activeCollection = collections.find(c => c.id === filter);
  const count = (f: Filter) => videos.filter(v => (f === "all" ? true : f === "unsorted" ? !v.collectionId : v.collectionId === f)).length;
  const totalSize = videos.reduce((n, v) => n + v.size, 0);
  const projectVideos = project.assets.filter(a => a.kind === "video" && !(a.libraryId && videos.some(v => v.id === a.libraryId)));
  const selectedInView = selected.filter(id => videos.some(v => v.id === id));

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try { await action(); } catch (e) { notify(errText(e)); alert(errText(e)); } finally { setBusy(false); }
  }

  async function uploadFiles(files: File[]) {
    const col = filter !== "all" && filter !== "unsorted" ? filter : null;
    const dupes: string[] = [];
    let added = 0;
    try {
      for (const [i, f] of files.entries()) {
        setUpload({ name: f.name, index: i + 1, total: files.length, fraction: 0 });
        const r = await libraryApi.upload(f, col, fraction => setUpload({ name: f.name, index: i + 1, total: files.length, fraction }));
        if (r.duplicate) dupes.push(f.name);
        else { added++; lib.put(r.video); }
      }
      notify(`Added ${added} video${added === 1 ? "" : "s"} to the library${dupes.length ? ` · already there: ${dupes.join(", ")}` : ""}`);
    } catch (e) {
      notify(errText(e));
      alert(errText(e));
    } finally {
      setUpload(null);
      void lib.reload();
    }
  }

  const addToProject = (ids: ID[]) => run(async () => {
    await ws.importFromLibrary(ids);
    notify(`Added ${ids.length} video${ids.length === 1 ? "" : "s"} to “${project.name}”. Find them in Assets and Story Cuts.`);
  });

  const moveSelected = (col: string) => run(async () => {
    await libraryApi.move(selectedInView, col || null);
    await lib.reload();
    setSelected([]);
  });

  const deleteSelected = () => {
    const n = selectedInView.length;
    if (!confirm(`Delete ${n} video${n === 1 ? "" : "s"} from the library? Projects that already use them keep their own copy.`)) return;
    void run(async () => {
      await libraryApi.remove(selectedInView);
      setSelected([]);
      await lib.reload();
    });
  };

  const toggle = (id: ID) => setSelected(s => (s.includes(id) ? s.filter(x => x !== id) : [...s, id]));

  if (lib.error && !lib.data) return <div className="content"><EmptyState>Could not load the video library: {lib.error}</EmptyState></div>;
  if (!lib.data) return <div className="content"><p className="muted">Loading the video library…</p></div>;

  return (
    <div className="content">
      <div className="section-head">
        <div>
          <span className="eyebrow">SHARED BY ALL PROJECTS</span><h3>Video library</h3>
          <p>{videos.length} video{videos.length === 1 ? "" : "s"} · {formatBytes(totalSize)} · {collections.length} collection{collections.length === 1 ? "" : "s"}. Keep your films and clips here once and use them in any project. Adding a video to a project takes no extra disk space.</p>
        </div>
        <div className="button-row">
          {projectVideos.length > 0 && <button className="button secondary" onClick={() => setSavingFromProject(true)}>Add from this project</button>}
          <button className="button secondary" onClick={() => { setLinking(true); void dl.refresh(true); }}>Download from links</button>
          <button className="button primary" disabled={!!upload} onClick={() => fileInput.current?.click()}>{upload ? "Uploading…" : "Upload videos +"}</button>
          <input ref={fileInput} type="file" hidden multiple accept="video/mp4,video/webm,video/quicktime,video/x-m4v,video/x-matroska,.mkv"
            onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ""; if (files.length) void uploadFiles(files); }} />
        </div>
      </div>

      {!lib.data.tools.ffmpeg && <div className="setup-note"><strong>One-time setup:</strong><p>Install ffmpeg (<code>sudo apt install ffmpeg</code>) for thumbnails, durations and scene scans. Videos can still be added without it.</p></div>}
      {upload && (
        <div className="panel vlib-upload">
          <span>Uploading <b>{upload.name}</b>{upload.total > 1 ? ` (${upload.index} of ${upload.total})` : ""} · {upload.fraction >= 1 ? "reading the video…" : `${Math.round(upload.fraction * 100)}%`}</span>
          <span className="vlib-bar"><span style={{ width: `${Math.round(upload.fraction * 100)}%` }} /></span>
        </div>
      )}

      {linking && <YtdlpSetup status={dl.ytdlp} onChange={dl.setYtdlp} />}
      {dl.downloads.some(d => d.status === "running" || d.status === "queued" || Date.now() - Date.parse(d.finishedAt ?? d.createdAt) < 30 * 60_000) && (
        <div className="panel vlib-downloads">
          <DownloadList downloads={dl.downloads.filter(d => d.status === "running" || d.status === "queued" || Date.now() - Date.parse(d.finishedAt ?? d.createdAt) < 30 * 60_000).slice(0, 10)} onChange={() => void dl.refresh()} />
        </div>
      )}

      <div className="vlib">
        <aside className="panel vlib-collections">
          <span className="field-label">COLLECTIONS</span>
          {renderColButton("all", "All videos")}
          {renderColButton("unsorted", "Unsorted")}
          {collections.map(c => renderColButton(c.id, c.name))}
          {newCol === null
            ? <button className="text-button vlib-new" onClick={() => setNewCol("")}>+ New collection</button>
            : <form className="vlib-col-form" onSubmit={e => {
                e.preventDefault();
                const name = newCol;
                void run(async () => { const c = await libraryApi.createCollection(name); setNewCol(null); await lib.reload(); setFilter(c.id); });
              }}>
                <input className="field compact" autoFocus value={newCol} placeholder="e.g. Horror films" onChange={e => setNewCol(e.target.value)} />
                <span className="button-row"><button className="tiny-button" type="submit" disabled={!newCol.trim() || busy}>Create</button><button className="tiny-button" type="button" onClick={() => setNewCol(null)}>Cancel</button></span>
              </form>}
          {activeCollection && (renaming === null
            ? <span className="button-row vlib-col-actions">
                <button className="tiny-button" onClick={() => setRenaming(activeCollection.name)}>Rename</button>
                <button className="tiny-button danger-text" onClick={() => {
                  if (!confirm(`Delete the collection “${activeCollection.name}”? Its ${count(activeCollection.id)} video(s) stay in the library as unsorted.`)) return;
                  void run(async () => { await libraryApi.deleteCollection(activeCollection.id); setFilter("all"); await lib.reload(); });
                }}>Delete collection</button>
              </span>
            : <form className="vlib-col-form" onSubmit={e => {
                e.preventDefault();
                const name = renaming;
                void run(async () => { await libraryApi.renameCollection(activeCollection.id, name); setRenaming(null); await lib.reload(); });
              }}>
                <input className="field compact" autoFocus value={renaming} onChange={e => setRenaming(e.target.value)} />
                <span className="button-row"><button className="tiny-button" type="submit" disabled={!renaming.trim() || busy}>Save</button><button className="tiny-button" type="button" onClick={() => setRenaming(null)}>Cancel</button></span>
              </form>)}
        </aside>

        <div className="vlib-main">
          <div className="panel toolbar">
            <label className="grow">SEARCH<input className="field" value={query} onChange={e => setQuery(e.target.value)} placeholder="Title, tag, note or source" /></label>
            <label>LICENCE
              <Dropdown value={license} onChange={setLicense} options={[{ value: "all", label: "Any licence" }, ...LICENSES.map(l => ({ value: l.id, label: l.label }))]} />
            </label>
            <label>SORT
              <Dropdown value={sort} onChange={v => setSort(v as Sort)} options={[
                { value: "newest", label: "Newest first" }, { value: "title", label: "Title A–Z" }, { value: "longest", label: "Longest first" }, { value: "largest", label: "Largest first" },
              ]} />
            </label>
          </div>

          {selectedInView.length > 0 && (
            <div className="panel vlib-selection">
              <b>{selectedInView.length} selected</b>
              <Dropdown ariaLabel="Move to collection" value="" disabled={busy} onChange={v => { if (v !== "") void moveSelected(v === "-" ? "" : v); }} options={[
                { value: "", label: "Move to…" }, { value: "-", label: "Unsorted" }, ...collections.map(c => ({ value: c.id, label: c.name })),
              ]} />
              <button className="button secondary" disabled={busy} onClick={() => void addToProject(selectedInView)}>Add to this project</button>
              <button className="button secondary danger-text" disabled={busy} onClick={deleteSelected}>Delete</button>
              <button className="tiny-button" onClick={() => setSelected(list.map(v => v.id))}>Select all {list.length}</button>
              <button className="tiny-button" onClick={() => setSelected([])}>Clear</button>
            </div>
          )}

          {list.length === 0
            ? <EmptyState>{videos.length
                ? "No videos match these filters."
                : "Your library is empty. Upload films and clips (big files are fine), or add the videos already in this project."}</EmptyState>
            : <div className="asset-grid vlib-grid">
                {list.map(v => {
                  const lic = licenseById(v.license);
                  return (
                    <div key={v.id} className={`asset-card vlib-card${selected.includes(v.id) ? " selected" : ""}`}>
                      <button className="vlib-open" onClick={() => setOpenId(v.id)}>
                        <span className="vlib-thumb">
                          {v.thumb
                            // eslint-disable-next-line @next/next/no-img-element
                            ? <img className="asset-preview" src={libraryThumbUrl(v.thumb)} alt="" loading="lazy" />
                            : <span className="asset-preview icon">▷</span>}
                          {v.duration > 0 && <span className="vlib-duration">{formatDuration(v.duration)}</span>}
                        </span>
                        <span className="asset-card-body">
                          <strong title={v.title}>{v.title}</strong>
                          <small>{[collections.find(c => c.id === v.collectionId)?.name ?? "Unsorted", resolution(v), formatBytes(v.size)].filter(Boolean).join(" · ")}</small>
                          <span className="chip-row">
                            <span className={`chip static${lic.monetizable === false || lic.monetizable === null ? " warn" : " on"}`} title={lic.hint}>{lic.label}</span>
                            {inProject.has(v.id) && <span className="chip static on">In this project</span>}
                            {v.scan && <span className="chip static" title="Scene scan saved: Story Cuts reuses it in every project">{v.scan.scenes} scenes</span>}
                          </span>
                        </span>
                      </button>
                      <label className="vlib-check" title="Select">
                        <input type="checkbox" checked={selected.includes(v.id)} onChange={() => toggle(v.id)} aria-label={`Select ${v.title}`} />
                      </label>
                    </div>
                  );
                })}
              </div>}
        </div>
      </div>

      {open && <VideoDetail key={open.id} video={open} collections={collections} inProject={inProject.has(open.id)} busy={busy}
        onSaved={lib.put} onAdd={() => void addToProject([open.id])} onClose={() => setOpenId(null)}
        onDelete={() => {
          if (!confirm(`Delete “${open.title}” from the library? Projects that already use it keep their own copy.`)) return;
          void run(async () => { await libraryApi.remove([open.id]); setOpenId(null); await lib.reload(); });
        }} />}

      {linking && <LinkDownloader collections={collections} defaultCollection={activeCollection?.id ?? ""} onClose={() => setLinking(false)} onStarted={() => void dl.refresh()} />}
      {savingFromProject && <SaveFromProject collections={collections} defaultCollection={activeCollection?.id ?? ""} onClose={() => setSavingFromProject(false)} onDone={() => void lib.reload()} />}
    </div>
  );

  function renderColButton(f: Filter, label: string) {
    return (
      <button key={f} className={`vlib-col${filter === f ? " active" : ""}`} onClick={() => { setFilter(f); setRenaming(null); }}>
        <span>{label}</span><small>{count(f)}</small>
      </button>
    );
  }
}

function VideoDetail({ video, collections, inProject, busy, onSaved, onAdd, onDelete, onClose }: {
  video: LibraryVideoView; collections: LibraryCollection[]; inProject: boolean; busy: boolean;
  onSaved: (v: LibraryVideoView) => void; onAdd: () => void; onDelete: () => void; onClose: () => void;
}) {
  const { notify } = useStudio();
  const [error, setError] = useState("");
  const lic = licenseById(video.license);
  const save = async (edit: Parameters<typeof libraryApi.edit>[1]) => {
    try {
      onSaved(await libraryApi.edit(video.id, edit));
      setError("");
    } catch (e) {
      setError(errText(e));
      notify(errText(e));
    }
  };

  return (
    <Modal title={video.title} onClose={onClose} wide>
      <div className="asset-detail">
        <div className="asset-detail-preview">
          <video className="asset-preview" src={libraryFileUrl(video.id)} controls preload="metadata" poster={video.thumb ? libraryThumbUrl(video.thumb) : undefined} />
          <p className="muted small">
            {[formatDuration(video.duration), video.width ? `${video.width}×${video.height}` : "", formatBytes(video.size), video.hasAudio ? "with sound" : video.duration ? "no sound" : ""].filter(Boolean).join(" · ")}
            <br />Added {timeAgo(video.createdAt)}{video.source.kind === "project" ? " from a project" : ""} · file: {video.originalName}
          </p>
          {video.scan
            ? <p className="small">Scene scan saved: <b>{video.scan.scenes}</b> scenes, {video.scan.described} described by the AI. Story Cuts reuses it in every project, so this video is never scanned twice.</p>
            : <p className="muted small">Not scanned yet. The first Story Cut that uses this video scans it once and saves the scenes here.</p>}
        </div>
        <div>
          <label>TITLE<input className="field" defaultValue={video.title} onBlur={e => { if (e.target.value.trim() !== video.title) void save({ title: e.target.value }); }} /></label>
          <label>COLLECTION
            <Dropdown value={video.collectionId ?? ""} onChange={v => void save({ collectionId: v || null })}
              options={[{ value: "", label: "Unsorted" }, ...collections.map(c => ({ value: c.id, label: c.name }))]} />
          </label>
          <label>TAGS (COMMA-SEPARATED)
            <input className="field" defaultValue={video.tags.join(", ")} placeholder="night, forest, 1920s, chase"
              onBlur={e => { const tags = parseTags(e.target.value); if (tags.join(",") !== video.tags.join(",")) void save({ tags }); }} />
          </label>
          <label>LICENCE
            <Dropdown value={video.license} onChange={v => void save({ license: v as LibraryVideoView["license"] })}
              options={LICENSES.map(l => ({ value: l.id, label: l.label, hint: l.hint }))} />
          </label>
          <p className={lic.monetizable === false ? "error-text" : lic.monetizable === null ? "warn-text" : "muted small"}>{lic.hint}</p>
          <label>SOURCE LINK<input className="field" defaultValue={video.source.url} placeholder="https://archive.org/details/…"
            onBlur={e => { if (e.target.value.trim() !== video.source.url) void save({ sourceUrl: e.target.value }); }} /></label>
          <label>CREDIT / AUTHOR<input className="field" defaultValue={video.source.author} placeholder="Who made it (for the video description)"
            onBlur={e => { if (e.target.value.trim() !== video.source.author) void save({ author: e.target.value }); }} /></label>
          <label>NOTES<textarea className="field textarea-small" defaultValue={video.notes} placeholder="What's in it, good moments, timestamps…"
            onBlur={e => { if (e.target.value !== video.notes) void save({ notes: e.target.value }); }} /></label>
          {error && <p className="error-text">{error}</p>}
          <div className="button-row modal-actions">
            {inProject
              ? <span className="chip static on">In this project</span>
              : <button className="button primary" disabled={busy} onClick={onAdd}>Add to this project</button>}
            {video.source.url && <a className="button secondary" href={video.source.url} target="_blank" rel="noreferrer">Open source</a>}
            <a className="button secondary" href={libraryFileUrl(video.id)} download={video.originalName || video.title}>Download</a>
            <button className="button secondary danger-text" disabled={busy} onClick={onDelete}>Delete from library</button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

/** Copies (hard-links) videos already in the open project into the library. */
function SaveFromProject({ collections, defaultCollection, onClose, onDone }: {
  collections: LibraryCollection[]; defaultCollection: string; onClose: () => void; onDone: () => void;
}) {
  const { ws, project, notify } = useStudio();
  const [chosen, setChosen] = useState<ID[]>([]);
  const [col, setCol] = useState(defaultCollection);
  const [busy, setBusy] = useState(false);
  const options = project.assets.filter(a => a.kind === "video").slice().reverse();

  async function save() {
    setBusy(true);
    try {
      await ws.saveNow();
      const r = await libraryApi.saveFromProject(project.id, chosen, col || null);
      ws.mutate(d => { for (const a of d.assets) if (r.links[a.id]) a.libraryId = r.links[a.id]; });
      notify(`Added ${r.added} video${r.added === 1 ? "" : "s"} to the library${r.added < chosen.length ? ` (${chosen.length - r.added} were already there)` : ""}`);
      onDone();
      onClose();
    } catch (e) {
      alert(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Add videos from this project to the library" onClose={onClose} wide>
      <p className="muted small">The files are shared, not copied, so this takes no extra disk space. Renders and stock clips can be added too.</p>
      <div className="picker-grid">
        {options.map(a => (
          <button key={a.id} type="button" className={`picker-item${chosen.includes(a.id) ? " selected" : ""}`}
            onClick={() => setChosen(c => (c.includes(a.id) ? c.filter(x => x !== a.id) : [...c, a.id]))}>
            <video className="asset-preview" src={`/api/projects/${project.id}/files/${a.id}`} preload="metadata" muted />
            <span title={a.name}>{a.libraryId ? "✓ " : ""}{a.name}</span>
          </button>
        ))}
      </div>
      <div className="button-row modal-actions">
        <Dropdown ariaLabel="Collection" value={col} onChange={setCol} options={[{ value: "", label: "Unsorted" }, ...collections.map(c => ({ value: c.id, label: c.name }))]} />
        <button className="button primary" disabled={!chosen.length || busy} onClick={() => void save()}>{busy ? "Adding…" : `Add ${chosen.length || ""} to library`}</button>
        <button className="tiny-button" onClick={() => setChosen(options.filter(a => !a.libraryId).map(a => a.id))}>Select all new</button>
        <button className="button secondary" onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}

/** "From Video Library" button + picker; `onPick` receives the chosen library video ids. */
export function LibraryPickButton({ label = "From Video Library", onPick }: { label?: string; onPick: (videoIds: ID[]) => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="button secondary" onClick={() => setOpen(true)}>{label}</button>
      {open && <LibraryPicker onPick={onPick} onClose={() => setOpen(false)} />}
    </>
  );
}

function LibraryPicker({ onPick, onClose }: { onPick: (videoIds: ID[]) => Promise<unknown>; onClose: () => void }) {
  const { notify } = useStudio();
  const lib = useLibrary();
  const [chosen, setChosen] = useState<ID[]>([]);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const collections = lib.data?.collections ?? [];
  const q = query.trim().toLowerCase();
  const list = (lib.data?.videos ?? [])
    .filter(v => filter === "all" || (filter === "unsorted" ? !v.collectionId : v.collectionId === filter))
    .filter(v => matches(v, q));

  return (
    <Modal title="Choose videos from the library" onClose={onClose} wide>
      <div className="toolbar vlib-picker-bar">
        <label className="grow">SEARCH<input className="field" value={query} onChange={e => setQuery(e.target.value)} placeholder="Title, tag or note" /></label>
        <label>COLLECTION
          <Dropdown value={filter} onChange={v => setFilter(v)} options={[
            { value: "all", label: "All videos" }, { value: "unsorted", label: "Unsorted" }, ...collections.map(c => ({ value: c.id, label: c.name })),
          ]} />
        </label>
      </div>
      {!lib.data
        ? <p className="muted">{lib.error || "Loading…"}</p>
        : list.length === 0
          ? <EmptyState>{lib.data.videos.length ? "No videos match." : "The Video Library is empty. Add videos in the Video Library tab."}</EmptyState>
          : <div className="picker-grid">
              {list.map(v => (
                <button key={v.id} type="button" className={`picker-item${chosen.includes(v.id) ? " selected" : ""}`}
                  onClick={() => setChosen(c => (c.includes(v.id) ? c.filter(x => x !== v.id) : [...c, v.id]))}>
                  {v.thumb
                    // eslint-disable-next-line @next/next/no-img-element
                    ? <img className="asset-preview" src={libraryThumbUrl(v.thumb)} alt="" loading="lazy" />
                    : <span className="asset-preview icon">▷</span>}
                  <span title={v.title}>{v.title} · {formatDuration(v.duration)}</span>
                </button>
              ))}
            </div>}
      <div className="button-row modal-actions">
        <button className="button primary" disabled={!chosen.length || busy} onClick={async () => {
          setBusy(true);
          try { await onPick(chosen); onClose(); } catch (e) { notify(errText(e)); alert(errText(e)); } finally { setBusy(false); }
        }}>{busy ? "Adding…" : `Add ${chosen.length || ""} selected`}</button>
        <button className="button secondary" onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}
