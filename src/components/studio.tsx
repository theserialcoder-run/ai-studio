"use client";
// Shared UI building blocks and the studio context used by every view.
import { createContext, useContext, useId, useRef, useState, type ReactNode } from "react";
import { assetById, fileUrl, formatBytes } from "@/lib/projectModel";
import type { Workspace } from "@/lib/client/useWorkspace";
import type { AiState } from "@/lib/client/useAi";
import type { Asset, AssetKind, ID, Project } from "@/lib/types";

export const TABS = [
  "Home", "Projects", "Productions",
  "Characters", "Locations", "Footage", "Assets",
  "AI Companion", "Image Studio", "Video Studio", "Voice Studio", "Script", "Shots",
  "App settings", "Project settings",
] as const;
export type Tab = (typeof TABS)[number];

/** Sidebar groups, in order. A null title = no heading (App settings sits on its own at the end).
 *  Project settings is not in the list: it opens from the "⚙ Settings" button on each card in Projects. */
export const TAB_GROUPS: { title: string | null; tabs: Tab[] }[] = [
  { title: "STUDIO", tabs: ["Home", "Projects", "Productions"] },
  { title: "LIBRARY", tabs: ["Characters", "Locations", "Footage", "Assets"] },
  { title: "TOOLS", tabs: ["AI Companion", "Image Studio", "Video Studio", "Voice Studio", "Script", "Shots"] },
  { title: null, tabs: ["App settings"] },
];

/** Tab names saved by earlier versions (the last open tab is remembered in the browser). */
export const RENAMED_TABS: Record<string, Tab> = { Overview: "Home", "Story Cuts": "Productions", "Video Library": "Footage", Settings: "App settings" };

export interface StudioCtx {
  ws: Workspace;
  ai: AiState;
  project: Project;
  notify: (message: string) => void;
  go: (tab: Tab) => void;
  /** Shot preselected when opening Image/Video Studio from the shot planner. */
  focusShotId: ID | null;
  setFocusShotId: (id: ID | null) => void;
  /** Scene preselected when opening the shot planner from the script studio. */
  focusSceneId: ID | null;
  setFocusSceneId: (id: ID | null) => void;
  /** Image to use as source / start frame when Image or Video Studio opens next. */
  pendingSourceId: ID | null;
  setPendingSourceId: (id: ID | null) => void;
}

export const StudioContext = createContext<StudioCtx | null>(null);

export function useStudio(): StudioCtx {
  const ctx = useContext(StudioContext);
  if (!ctx) throw new Error("useStudio must be used inside an open project");
  return ctx;
}

/* ----------------------------------------------------------------- form bits */

export function TextField({ label, value, onChange, placeholder, multiline, rows, mono }: {
  label: string; value: string; onChange: (v: string) => void; placeholder?: string; multiline?: boolean; rows?: number; mono?: boolean;
}) {
  return (
    <label>
      {label}
      {multiline
        ? <textarea className={`field${mono ? " mono-field" : ""}`} rows={rows ?? 3} value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} />
        : <input className="field" value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} />}
    </label>
  );
}

/** Free text input with suggestions (camera angle, framing, …). */
export function SuggestField({ label, value, onChange, options, placeholder }: {
  label: string; value: string; onChange: (v: string) => void; options: string[]; placeholder?: string;
}) {
  const listId = useId();
  return (
    <label>
      {label}
      <input className="field" list={listId} value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} />
      <datalist id={listId}>{options.map(o => <option key={o} value={o} />)}</datalist>
    </label>
  );
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  return (
    <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal${wide ? " wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="panel-head"><h3>{title}</h3><button className="tiny-button" onClick={onClose}>Close ✕</button></div>
        {children}
      </div>
    </div>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <div className="empty-state">{children}</div>;
}

/* -------------------------------------------------------------------- assets */

const KIND_ICON: Record<AssetKind, string> = { image: "▧", video: "▷", audio: "♪", document: "≡", other: "◇" };

export function AssetPreview({ asset, controls, still }: { asset: Asset; controls?: boolean; /** Videos: a cached JPEG frame (2 s in) instead of a <video>, which often shows only black. */ still?: boolean }) {
  const { project } = useStudio();
  const url = fileUrl(project.id, asset.id);
  if (asset.kind === "video" && still && !controls) {
    const frame = (t: number) => `/api/projects/${project.id}/storycuts/still?asset=${asset.id}&t=${t.toFixed(1)}`;
    // eslint-disable-next-line @next/next/no-img-element
    return <img className="asset-preview" src={frame(2)} alt={asset.name} loading="lazy" onError={e => { if (!e.currentTarget.src.endsWith("t=0.0")) e.currentTarget.src = frame(0); }} />;
  }
  if (asset.kind === "image") {
    // eslint-disable-next-line @next/next/no-img-element
    return <img className="asset-preview" src={url} alt={asset.name} loading="lazy" />;
  }
  if (asset.kind === "video") return <video className="asset-preview" src={url} controls={controls} preload="metadata" muted={!controls} />;
  if (asset.kind === "audio" && controls) return <div className="asset-preview icon audio"><AudioPlayer src={url} /></div>;
  return <div className="asset-preview icon">{KIND_ICON[asset.kind]}</div>;
}

const MEDIA_ERRORS: Record<number, string> = {
  1: "playback was stopped",
  2: "a network error interrupted loading",
  3: "the browser could not decode this file",
  4: "the browser can't play this file or couldn't load it",
};

/** Audio element that shows why playback failed instead of failing silently. */
export function AudioPlayer({ src }: { src: string }) {
  const [error, setError] = useState("");
  return (
    <span className="audio-player">
      <audio src={src} controls preload="metadata" onError={e => setError(MEDIA_ERRORS[e.currentTarget.error?.code ?? 4] ?? "unknown error")} onLoadedMetadata={() => setError("")} />
      {error && <small className="error-text">Can&apos;t play: {error}. <a href={src} target="_blank" rel="noreferrer">Open the file</a> or download it.</small>}
    </span>
  );
}

export function assetLabel(a: Asset) {
  return `${a.kind} · ${formatBytes(a.size)}`;
}

/** Upload button; calls onFiles with the chosen files. */
export function UploadButton({ label, accept, multiple = true, onFiles, className = "button secondary" }: {
  label: string; accept?: string; multiple?: boolean; onFiles: (files: File[]) => Promise<unknown>; className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const { notify } = useStudio();
  return (
    <>
      <button type="button" className={className} disabled={busy} onClick={() => input.current?.click()}>{busy ? "Uploading…" : label}</button>
      <input
        ref={input} type="file" hidden accept={accept} multiple={multiple}
        onChange={async e => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (!files.length) return;
          setBusy(true);
          try { await onFiles(files); } catch (err) { notify(err instanceof Error ? err.message : "Upload failed"); } finally { setBusy(false); }
        }}
      />
    </>
  );
}

/** Picker categories, first match wins (a file is listed once). Built from tags, kind and the name. */
export const PICK_CATEGORIES: { key: string; label: string; test: (a: Asset) => boolean }[] = [
  { key: "ray", label: "Ray", test: a => a.tags.includes("ray") },
  { key: "cards", label: "Motion graphics", test: a => a.tags.includes("motion-graphic") },
  { key: "memes", label: "Memes", test: a => a.tags.includes("meme") || /meme/i.test(a.name) },
  { key: "ai", label: "AI pictures", test: a => a.tags.includes("ai-image") || a.tags.includes("generated") },
  { key: "stock", label: "Stock clips", test: a => a.tags.includes("stock") },
  { key: "youtube", label: "YouTube", test: a => a.tags.includes("youtube") || a.tags.includes("online-clip") || /youtube/i.test(a.name) },
  { key: "pictures", label: "Pictures", test: a => a.kind === "image" },
  { key: "videos", label: "Your videos", test: a => a.kind === "video" },
  { key: "other", label: "Other", test: () => true },
];
export const pickCategory = (a: Asset) => PICK_CATEGORIES.find(c => c.test(a))!.key;

/** Choose existing assets from the project library. */
export function AssetPicker({ kinds = ["image"], exclude = [], selected = [], onPick, onClose, title = "Choose from asset library", newestFirst = false, single = false, categorized = false }: {
  kinds?: AssetKind[]; exclude?: ID[]; selected?: ID[]; onPick: (ids: ID[]) => void; onClose: () => void; title?: string;
  /** Show the latest files first. */ newestFirst?: boolean;
  /** One click picks one file and closes. */ single?: boolean;
  /** Category chips (Ray, memes, stock…) and, under "All", one section per category. */ categorized?: boolean;
}) {
  const { project } = useStudio();
  const [chosen, setChosen] = useState<ID[]>(selected);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const q = query.trim().toLowerCase();
  const all = project.assets.filter(a => kinds.includes(a.kind) && !exclude.includes(a.id));
  const searched = (newestFirst ? [...all].reverse() : all).filter(a => !q || `${a.name} ${a.tags.join(" ")} ${a.notes}`.toLowerCase().includes(q));
  const counts = new Map<string, number>();
  if (categorized) for (const a of searched) counts.set(pickCategory(a), (counts.get(pickCategory(a)) ?? 0) + 1);
  const options = categorized && category !== "all" ? searched.filter(a => pickCategory(a) === category) : searched;
  const item = (a: Asset) => (
    <button key={a.id} type="button" className={`picker-item${chosen.includes(a.id) ? " selected" : ""}`}
      onClick={() => single ? (onPick([a.id]), onClose()) : setChosen(c => (c.includes(a.id) ? c.filter(x => x !== a.id) : [...c, a.id]))}>
      <AssetPreview asset={a} still />
      <span title={a.name}>{a.name}</span>
    </button>
  );
  return (
    <Modal title={title} onClose={onClose} wide>
      {all.length > 8 && <input className="field picker-search" type="search" placeholder="Search by name, tag or notes…" value={query} onChange={e => setQuery(e.target.value)} autoFocus />}
      {categorized && (
        <div className="chip-select picker-categories" role="radiogroup" aria-label="Category">
          <button type="button" className={`chip${category === "all" ? " on" : ""}`} aria-pressed={category === "all"} onClick={() => setCategory("all")}>All {searched.length}</button>
          {PICK_CATEGORIES.filter(c => counts.get(c.key)).map(c => (
            <button key={c.key} type="button" className={`chip${category === c.key ? " on" : ""}`} aria-pressed={category === c.key} onClick={() => setCategory(c.key)}>{c.label} {counts.get(c.key)}</button>
          ))}
        </div>
      )}
      {options.length === 0
        ? <EmptyState>{all.length ? "Nothing matches that search." : "No matching assets in this project yet. Upload files in the Assets library or use the upload button."}</EmptyState>
        : categorized && category === "all"
          ? <div className="picker-sections">
              {PICK_CATEGORIES.filter(c => counts.get(c.key)).map(c => (
                <section key={c.key}>
                  <h4 className="picker-section-title">{c.label} <small className="muted">{counts.get(c.key)}</small></h4>
                  <div className="picker-grid">{options.filter(a => pickCategory(a) === c.key).map(item)}</div>
                </section>
              ))}
            </div>
          : <div className="picker-grid">{options.map(item)}</div>}
      <div className="button-row modal-actions">
        {!single && <button className="button primary" disabled={!chosen.length} onClick={() => { onPick(chosen); onClose(); }}>Add {chosen.length || ""} selected</button>}
        <button className="button secondary" onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}

/**
 * Reference-image manager for any record (character, variation, location,
 * angle, shot). Linking only stores asset IDs; files stay in the asset library.
 */
export function ReferenceImages({ assetIds, primaryId, link, unlink, setPrimary, activity, kinds = ["image"], accept = "image/*" }: {
  assetIds: ID[];
  primaryId?: ID | null;
  link: (draft: Project, ids: ID[]) => void;
  unlink: (draft: Project, id: ID) => void;
  setPrimary?: (draft: Project, id: ID) => void;
  activity: string;
  kinds?: AssetKind[];
  accept?: string;
}) {
  const { ws, project } = useStudio();
  const [picking, setPicking] = useState(false);
  const assets = assetIds.map(id => assetById(project, id)).filter((a): a is Asset => !!a);
  return (
    <div className="ref-images">
      {assets.length === 0
        ? <p className="muted small">No reference files linked yet.</p>
        : <div className="thumb-grid">
            {assets.map(a => (
              <figure key={a.id} className={`thumb${primaryId === a.id ? " primary" : ""}`}>
                <AssetPreview asset={a} controls={a.kind === "audio" || a.kind === "video"} />
                <figcaption>
                  <span title={a.name}>{a.name}</span>
                  <span className="thumb-actions">
                    {setPrimary && (primaryId === a.id
                      ? <em className="gold">★ Primary</em>
                      : <button className="tiny-button" onClick={() => ws.mutate(d => setPrimary(d, a.id), activity)}>☆ Primary</button>)}
                    <button className="tiny-button" onClick={() => ws.mutate(d => unlink(d, a.id), activity)}>Unlink</button>
                  </span>
                </figcaption>
              </figure>
            ))}
          </div>}
      <div className="button-row">
        <UploadButton label="Upload images" accept={accept} onFiles={files => ws.uploadFiles(files, (d, added) => link(d, added.map(a => a.id)), activity)} />
        <button type="button" className="button secondary" onClick={() => setPicking(true)}>Add from library</button>
      </div>
      {picking && <AssetPicker kinds={kinds} exclude={assetIds} onPick={ids => ws.mutate(d => link(d, ids), activity)} onClose={() => setPicking(false)} />}
    </div>
  );
}

/** Small up/down/duplicate/delete control group. */
export function RowActions({ onUp, onDown, onDuplicate, onDelete, deleteLabel = "Delete" }: {
  onUp?: () => void; onDown?: () => void; onDuplicate?: () => void; onDelete?: () => void; deleteLabel?: string;
}) {
  return (
    <span className="row-actions">
      {onUp && <button className="icon-mini" title="Move up" aria-label="Move up" onClick={onUp}>↑</button>}
      {onDown && <button className="icon-mini" title="Move down" aria-label="Move down" onClick={onDown}>↓</button>}
      {onDuplicate && <button className="tiny-button" onClick={onDuplicate}>Duplicate</button>}
      {onDelete && <button className="tiny-button danger-text" onClick={onDelete}>{deleteLabel}</button>}
    </span>
  );
}
