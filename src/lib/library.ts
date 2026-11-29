// Video Library: footage shared by every project (films, stock clips, downloads), organized in
// collections with tags, notes and a licence. PURE: types and helpers only, safe for client and server.
//
// Files live in data/library/files/. A project uses a library video through a hard link in its own
// files folder (an Asset with `libraryId`), so no disk space is duplicated and deleting either side
// never breaks the other. Scene scans (Story Cuts) are cached per video and reused by every project.
import type { ID } from "./types";

export type LicenseId = "unknown" | "own" | "public-domain" | "cc" | "stock" | "copyrighted";

export const LICENSES: { id: LicenseId; label: string; hint: string; monetizable: boolean | null }[] = [
  { id: "unknown", label: "Not checked", hint: "Check the rights before you use it on a monetized channel.", monetizable: null },
  { id: "own", label: "My own footage", hint: "You filmed or made it.", monetizable: true },
  { id: "public-domain", label: "Public domain", hint: "Free to use. Check the film's status (e.g. pre-1930, or marked public domain).", monetizable: true },
  { id: "cc", label: "Creative Commons", hint: "Usually needs credit; check it allows commercial use (not NC).", monetizable: true },
  { id: "stock", label: "Free stock", hint: "Pixabay / Pexels licence: free for commercial use, credit appreciated.", monetizable: true },
  { id: "copyrighted", label: "Copyrighted", hint: "Likely claimed by YouTube Content ID. Avoid on a monetized channel.", monetizable: false },
];

export const licenseById = (id: string) => LICENSES.find(l => l.id === id) ?? LICENSES[0];

export interface LibraryScene {
  start: number; // seconds in the video
  end: number;
  frames: string[]; // keyframe names in data/library/frames/
  description: string; // AI (or project) description, "" = not described yet
}

/** One cached scene scan of a whole video (Story Cuts "find scenes") at one sensitivity. */
export interface LibraryScan {
  threshold: number; // ffmpeg scene threshold used
  limit: number; // max scenes kept for this video when it was scanned
  truncated: boolean; // more scenes were found than `limit` (the longest were kept)
  scenes: LibraryScene[];
  createdAt: string;
}

export interface LibraryVideo {
  id: ID;
  title: string;
  originalName: string;
  fileName: string; // in data/library/files/
  mimeType: string;
  size: number;
  duration: number; // seconds (0 = unknown, e.g. ffmpeg missing)
  width: number;
  height: number;
  hasAudio: boolean;
  thumb: string; // thumbnail name in data/library/frames/ ("" = none)
  collectionId: ID | null; // null = unsorted
  tags: string[];
  notes: string;
  license: LicenseId;
  source: { kind: "upload" | "project" | "download"; url: string; author: string };
  scans: LibraryScan[];
  createdAt: string;
  updatedAt: string;
}

export interface LibraryCollection {
  id: ID;
  name: string;
  createdAt: string;
}

export interface LibraryDoc {
  videos: LibraryVideo[]; // newest first
  collections: LibraryCollection[]; // display order
}

/** What the browser gets: scans are summarized (frames stay on the server). */
export interface LibraryVideoView extends Omit<LibraryVideo, "scans"> {
  scan: { scenes: number; described: number } | null;
}

export interface LibraryView {
  videos: LibraryVideoView[];
  collections: LibraryCollection[];
  tools: { ffmpeg: boolean };
}

/** Editable fields (PATCH). */
export type LibraryVideoEdit = Partial<Pick<LibraryVideo, "title" | "collectionId" | "tags" | "notes" | "license">> & {
  sourceUrl?: string;
  author?: string;
};

export function formatDuration(sec: number): string {
  if (!(sec > 0)) return "–";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

export const libraryFileUrl = (videoId: ID) => `/api/library/videos/${videoId}/file`;
export const libraryThumbUrl = (name: string) => `/api/library/frames/${name}`;

/** Tags typed as "a, b, c": trimmed, de-duplicated, at most 30. */
export function parseTags(text: string): string[] {
  return [...new Set(text.split(",").map(t => t.trim().slice(0, 40)).filter(Boolean))].slice(0, 30);
}

/* ----------------------------------------------------------- online footage */

export type FootageLicense = "cc" | "public-domain" | "copyrighted" | "unknown";

/** A search result from YouTube or the Internet Archive (nothing is downloaded until chosen). */
export interface FootageCandidate {
  id: string; // "yt:<id>" or "ia:<identifier>"
  source: "youtube" | "archive";
  url: string; // canonical page URL
  title: string;
  author: string;
  duration: number; // seconds, 0 = unknown
  thumb: string; // https image URL
  views: number;
  license: FootageLicense;
  query: string;
}

export const DOWNLOAD_QUALITIES = [720, 1080, 1440, 2160] as const;

/** A queued/finished download into the Video Library (data/library/downloads.json). */
export interface DownloadRecord {
  id: ID;
  url: string;
  title: string;
  thumb: string;
  author: string;
  license: FootageLicense;
  maxHeight: number;
  collectionId: ID | null;
  /** The story cut that asked for it: the client adds the finished video there once. */
  projectId: ID | null;
  cutId: ID | null;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  error: string | null;
  videoId: ID | null; // library video when finished
  createdAt: string;
  finishedAt: string | null;
}

export interface DownloadView extends DownloadRecord {
  progress: string | null;
  fraction: number | null;
}

export interface YtdlpStatusView {
  ok: boolean;
  installed: boolean;
  version: string;
  ageDays: number | null;
  managed: boolean;
  jsRuntime: boolean;
  message: string;
}

/** The same video on YouTube in any link form → one key (so the library knows what it already has). */
export function footageKey(url: string): string {
  const yt = /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{6,20})/.exec(url);
  if (yt) return `yt:${yt[1]}`;
  const ia = /archive\.org\/(?:details|download)\/([A-Za-z0-9._-]+)/.exec(url);
  if (ia) return `ia:${ia[1]}`;
  return url.trim().replace(/[#?].*$/, "").replace(/\/$/, "").toLowerCase();
}
