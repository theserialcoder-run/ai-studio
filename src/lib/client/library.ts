"use client";
// Video Library: typed wrappers around /api/library and a hook holding the library state.
import { useCallback, useEffect, useRef, useState } from "react";
import type { DownloadRecord, DownloadView, FootageCandidate, LibraryCollection, LibraryVideoEdit, LibraryVideoView, LibraryView, YtdlpStatusView } from "../library";
import type { Asset, ID } from "../types";
import { ApiError } from "./api";

async function json<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError((data as { error?: string }).error || `Request failed (${res.status})`, res.status);
  return data as T;
}
const send = (url: string, method: string, body?: unknown) =>
  fetch(url, { method, headers: body === undefined ? undefined : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

export const libraryApi = {
  get: () => fetch("/api/library", { cache: "no-store" }).then(r => json<LibraryView>(r)),

  /** Streams one file as the request body; reports upload progress (0–1). */
  upload: (file: File, collectionId: ID | null, onProgress?: (fraction: number) => void) =>
    new Promise<{ video: LibraryVideoView; duplicate: boolean }>((resolve, reject) => {
      const q = new URLSearchParams({ name: file.name });
      if (collectionId) q.set("collection", collectionId);
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/library/upload?${q}`);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
      xhr.onload = () => {
        let data: { error?: string } = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data as { video: LibraryVideoView; duplicate: boolean });
        else reject(new ApiError(data.error || `Upload failed (${xhr.status})`, xhr.status));
      };
      xhr.onerror = () => reject(new ApiError(`The upload of ${file.name} was interrupted. Is Wonderboy still running?`, 0));
      xhr.send(file);
    }),

  edit: (id: ID, edit: LibraryVideoEdit) => send(`/api/library/videos/${id}`, "PATCH", edit).then(r => json<{ video: LibraryVideoView }>(r)).then(d => d.video),
  move: (ids: ID[], collectionId: ID | null) => send("/api/library", "POST", { action: "move", ids, collectionId }).then(r => json<{ moved: number }>(r)),
  remove: (ids: ID[]) => send("/api/library", "POST", { action: "delete", ids }).then(r => json<{ deleted: number }>(r)),

  createCollection: (name: string) => send("/api/library/collections", "POST", { name }).then(r => json<{ collection: LibraryCollection }>(r)).then(d => d.collection),
  renameCollection: (id: ID, name: string) => send(`/api/library/collections/${id}`, "PATCH", { name }).then(r => json<{ collection: LibraryCollection }>(r)),
  deleteCollection: (id: ID) => send(`/api/library/collections/${id}`, "DELETE").then(r => json<{ ok: true }>(r)),

  downloads: (check = false) => fetch(`/api/library/downloads${check ? "?check=1" : ""}`, { cache: "no-store" }).then(r => json<{ downloads: DownloadView[]; ytdlp: YtdlpStatusView }>(r)),
  startDownloads: (body: { items: { url: string; title?: string; thumb?: string; author?: string; license?: string; query?: string }[]; maxHeight: number; collectionId: ID | null; projectId?: ID; cutId?: ID }) =>
    send("/api/library/downloads", "POST", { action: "start", ...body }).then(r => json<{ downloads: DownloadRecord[] }>(r)),
  cancelDownload: (id: ID) => send("/api/library/downloads", "POST", { action: "cancel", id }).then(r => json<{ ok: true }>(r)),
  retryDownload: (id: ID) => send("/api/library/downloads", "POST", { action: "retry", id }).then(r => json<{ downloads: DownloadRecord[] }>(r)),
  installYtdlp: () => send("/api/library/downloads", "POST", { action: "install-ytdlp" }).then(r => json<{ ytdlp: YtdlpStatusView }>(r)).then(d => d.ytdlp),
  search: (body: { query: string; youtube: boolean; archive: boolean; ccOnly: boolean; limit?: number }) =>
    send("/api/library/search", "POST", body).then(r => json<{ results: FootageCandidate[]; errors: string[] }>(r)),
  planSearches: (projectId: ID, cutId: ID, notes: string) =>
    send(`/api/projects/${projectId}/storycuts/footage`, "POST", { cutId, notes }).then(r => json<{ searches: { query: string; why: string }[]; links: string[]; by: string }>(r)),

  /** The collection with this name, created if needed. */
  ensureCollection: async (name: string): Promise<LibraryCollection> => {
    const clean = name.trim().slice(0, 80) || "Downloads";
    const find = async () => (await libraryApi.get()).collections.find(c => c.name.toLowerCase() === clean.toLowerCase());
    const have = await find();
    if (have) return have;
    try { return await libraryApi.createCollection(clean); } catch (e) { const again = await find(); if (again) return again; throw e; }
  },

  importToProject: (projectId: ID, videoIds: ID[]) =>
    send(`/api/projects/${projectId}/library`, "POST", { action: "import", videoIds }).then(r => json<{ assets: Asset[] }>(r)).then(d => d.assets),
  saveFromProject: (projectId: ID, assetIds: ID[], collectionId: ID | null) =>
    send(`/api/projects/${projectId}/library`, "POST", { action: "save", assetIds, collectionId }).then(r => json<{ links: Record<ID, ID>; added: number }>(r)),
};

/** Loads the library once and keeps it in sync with edits made through it. */
export function useLibrary() {
  const [data, setData] = useState<LibraryView | null>(null);
  const [error, setError] = useState("");

  const reload = useCallback(async () => {
    try {
      setData(await libraryApi.get());
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the video library.");
    }
  }, []);
  useEffect(() => { void reload(); }, [reload]);

  /** Replaces one video in the local list (after an edit). */
  const put = useCallback((v: LibraryVideoView) => {
    setData(d => (d ? { ...d, videos: d.videos.some(x => x.id === v.id) ? d.videos.map(x => (x.id === v.id ? v : x)) : [v, ...d.videos] } : d));
  }, []);

  return { data, error, reload, put };
}

/** Download list + yt-dlp status; polls every 2 s while something is queued or running. */
export function useDownloads() {
  const [downloads, setDownloads] = useState<DownloadView[]>([]);
  const [ytdlp, setYtdlp] = useState<YtdlpStatusView | null>(null);
  const alive = useRef(true);
  const refresh = useCallback(async (check = false) => {
    try {
      const r = await libraryApi.downloads(check);
      if (!alive.current) return;
      setDownloads(r.downloads);
      setYtdlp(r.ytdlp);
    } catch { /* keep the last list */ }
  }, []);
  useEffect(() => { alive.current = true; void refresh(); return () => { alive.current = false; }; }, [refresh]);
  const busy = downloads.some(d => d.status === "running" || d.status === "queued");
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => { void refresh(); }, 2000);
    return () => clearInterval(t);
  }, [busy, refresh]);
  return { downloads, ytdlp, setYtdlp, refresh, busy };
}
