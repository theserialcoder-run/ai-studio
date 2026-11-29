// Video Library storage. Server-only.
//
//   data/library/library.json     videos + collections (server-owned, written under a lock)
//   data/library/files/<id>.<ext> the videos
//   data/library/frames/          thumbnails and cached scene keyframes
//
// Projects use a library video through a hard link (same file, no extra disk space). Deleting the
// library entry or the project asset removes only that link; the other side keeps working.
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { assetKindFromMime, newId, nowIso } from "../projectModel";
import { LICENSES, footageKey, parseTags, type LibraryCollection, type LibraryDoc, type LibraryScan, type LibraryScene, type LibraryVideo, type LibraryVideoEdit, type LibraryVideoView, type LibraryView } from "../library";
import type { Asset, ID } from "../types";
import { extractFrame, mediaTools, probe } from "./media";
import { dataRoot, findFile, isValidId, mimeForFile, readProject, StorageError, withLock, writeAtomic } from "./storage";

export const MAX_LIBRARY_UPLOAD = 8 * 1024 * 1024 * 1024; // 8 GB per video
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "m4v", "mkv"]);
const FRAME_RE = /^[A-Za-z0-9_-]{1,80}\.jpg$/;
const MAX_SCANS = 2; // per video: the latest two sensitivities

const root = () => path.join(dataRoot(), "library");
const docFile = () => path.join(root(), "library.json");
const filesDir = () => path.join(root(), "files");
const framesDir = () => path.join(root(), "frames");
const LOCK = "library";

/* ------------------------------------------------------------------ document */

const str = (v: unknown, max = 4000) => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v: unknown) => (typeof v === "number" && isFinite(v) && v >= 0 ? v : 0);

function normalizeScene(raw: unknown): LibraryScene | null {
  const s = raw as Record<string, unknown> | null;
  if (!s || typeof s !== "object") return null;
  const start = num(s.start), end = num(s.end);
  if (!(end > start)) return null;
  return { start, end, frames: Array.isArray(s.frames) ? s.frames.filter((f): f is string => typeof f === "string" && FRAME_RE.test(f)) : [], description: str(s.description, 800) };
}

function normalizeDoc(raw: unknown): LibraryDoc {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const collections: LibraryCollection[] = (Array.isArray(r.collections) ? r.collections : [])
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object" && typeof c.id === "string")
    .map(c => ({ id: c.id as string, name: str(c.name, 80) || "Collection", createdAt: str(c.createdAt) || nowIso() }));
  const colIds = new Set(collections.map(c => c.id));
  const videos: LibraryVideo[] = (Array.isArray(r.videos) ? r.videos : [])
    .filter((v): v is Record<string, unknown> => !!v && typeof v === "object" && typeof v.id === "string" && typeof v.fileName === "string")
    .map(v => {
      const src = (v.source && typeof v.source === "object" ? v.source : {}) as Record<string, unknown>;
      const t = nowIso();
      return {
        id: v.id as string,
        title: str(v.title, 200) || str(v.originalName, 200) || "Video",
        originalName: str(v.originalName, 300),
        fileName: path.basename(v.fileName as string),
        mimeType: str(v.mimeType, 100) || mimeForFile(v.fileName as string),
        size: num(v.size), duration: num(v.duration), width: num(v.width), height: num(v.height), hasAudio: v.hasAudio === true,
        thumb: typeof v.thumb === "string" && FRAME_RE.test(v.thumb) ? v.thumb : "",
        collectionId: typeof v.collectionId === "string" && colIds.has(v.collectionId) ? v.collectionId : null,
        tags: Array.isArray(v.tags) ? v.tags.filter((x): x is string => typeof x === "string").slice(0, 30) : [],
        notes: str(v.notes),
        license: LICENSES.some(l => l.id === v.license) ? v.license as LibraryVideo["license"] : "unknown",
        source: { kind: src.kind === "project" || src.kind === "download" ? src.kind : "upload", url: str(src.url, 2000), author: str(src.author, 200) },
        scans: (Array.isArray(v.scans) ? v.scans : []).map(sc => {
          const s = sc as Record<string, unknown>;
          return {
            threshold: num(s.threshold), limit: num(s.limit), truncated: s.truncated === true, createdAt: str(s.createdAt) || t,
            scenes: (Array.isArray(s.scenes) ? s.scenes : []).map(normalizeScene).filter((x): x is LibraryScene => !!x),
          };
        }).filter(s => s.scenes.length).slice(0, MAX_SCANS),
        createdAt: str(v.createdAt) || t,
        updatedAt: str(v.updatedAt) || t,
      };
    });
  return { videos, collections };
}

export async function readLibrary(): Promise<LibraryDoc> {
  try {
    return normalizeDoc(JSON.parse(await fs.readFile(docFile(), "utf8")));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { videos: [], collections: [] };
    throw new StorageError("The video library file is corrupted. A previous version is kept in data/library/library.json.bak.", 500);
  }
}

async function updateLibrary<T>(fn: (doc: LibraryDoc) => T | Promise<T>): Promise<T> {
  return withLock(LOCK, async () => {
    const doc = await readLibrary();
    const result = await fn(doc);
    await fs.mkdir(root(), { recursive: true });
    await writeAtomic(docFile(), JSON.stringify(doc, null, 2));
    return result;
  });
}

/** A video as the browser sees it (scan summarized, frames stay on the server). */
export function toView({ scans, ...v }: LibraryVideo): LibraryVideoView {
  const s = scans[0];
  return { ...v, scan: s ? { scenes: s.scenes.length, described: s.scenes.filter(x => x.description.trim()).length } : null };
}

export async function libraryView(): Promise<LibraryView> {
  const doc = await readLibrary();
  return {
    collections: doc.collections,
    videos: doc.videos.map(toView),
    tools: { ffmpeg: (await mediaTools()).ok },
  };
}

function findVideo(doc: LibraryDoc, id: string): LibraryVideo {
  const v = isValidId(id) ? doc.videos.find(x => x.id === id) : undefined;
  if (!v) throw new StorageError("That video is not in the library any more.", 404);
  return v;
}

export function libraryFilePath(v: Pick<LibraryVideo, "fileName">): string {
  return path.join(filesDir(), path.basename(v.fileName));
}

export async function libraryFile(id: string): Promise<{ filePath: string; size: number; mimeType: string; name: string } | null> {
  const doc = await readLibrary();
  const v = isValidId(id) ? doc.videos.find(x => x.id === id) : undefined;
  if (!v) return null;
  const filePath = libraryFilePath(v);
  try {
    const st = await fs.stat(filePath);
    return { filePath, size: st.size, mimeType: v.mimeType, name: v.originalName || v.title };
  } catch {
    return null;
  }
}

export function libraryFramePath(name: string): string | null {
  return FRAME_RE.test(name) ? path.join(framesDir(), name) : null;
}

/* -------------------------------------------------------------------- adding */

const extOf = (name: string) => (/\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1] ?? "").toLowerCase();

/** Duration, size and a thumbnail (best effort: without ffmpeg the video is still added). */
async function inspect(filePath: string, id: string): Promise<Pick<LibraryVideo, "duration" | "width" | "height" | "hasAudio" | "thumb">> {
  const out = { duration: 0, width: 0, height: 0, hasAudio: false, thumb: "" };
  if (!(await mediaTools()).ok) return out;
  try {
    const p = await probe(filePath);
    Object.assign(out, { duration: p.duration, width: p.width, height: p.height, hasAudio: p.hasAudio });
    await fs.mkdir(framesDir(), { recursive: true });
    const thumb = `thumb-${id}.jpg`;
    await extractFrame(filePath, Math.min(p.duration * 0.1, 30), path.join(framesDir(), thumb));
    out.thumb = thumb;
  } catch { /* unreadable: keep zeros, the file is still usable */ }
  return out;
}

function makeVideo(id: string, fileName: string, size: number, originalName: string, info: Awaited<ReturnType<typeof inspect>>, source: LibraryVideo["source"], collectionId: ID | null): LibraryVideo {
  const t = nowIso();
  return {
    id, title: originalName.replace(/\.[A-Za-z0-9]{1,10}$/, "").replace(/[_]+/g, " ").trim().slice(0, 200) || "Video",
    originalName: originalName.slice(0, 300), fileName, mimeType: mimeForFile(fileName), size, ...info,
    collectionId, tags: [], notes: "", license: "unknown", source, scans: [], createdAt: t, updatedAt: t,
  };
}

/**
 * Streams an upload (the raw request body) straight to disk, so big films never sit in memory.
 * Returns the existing video instead when a file with the same name and size is already in the library.
 */
export async function addUpload(body: WebReadableStream<Uint8Array> | null, originalName: string, collectionId: string | null): Promise<{ video: LibraryVideo; duplicate: boolean }> {
  if (!body) throw new StorageError("No file received.", 400);
  const name = path.basename(originalName || "video.mp4").slice(0, 300);
  const ext = extOf(name);
  if (!VIDEO_EXT.has(ext)) throw new StorageError(`${name}: the library takes videos (mp4, webm, mov, m4v, mkv).`, 400);
  const id = randomUUID();
  const fileName = `${id}.${ext}`;
  await fs.mkdir(filesDir(), { recursive: true });
  const dest = path.join(filesDir(), fileName);
  const tmp = `${dest}.part`;
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > MAX_LIBRARY_UPLOAD) cb(new StorageError(`${name} is larger than ${MAX_LIBRARY_UPLOAD / 1024 ** 3} GB.`, 413));
      else cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(body), counter, createWriteStream(tmp));
  } catch (e) {
    await fs.rm(tmp, { force: true });
    if (e instanceof StorageError) throw e;
    throw new StorageError(`The upload of ${name} was interrupted. Try again.`, 400);
  }
  if (size === 0) { await fs.rm(tmp, { force: true }); throw new StorageError(`${name} is empty.`, 400); }

  const existing = (await readLibrary()).videos.find(v => v.size === size && v.originalName === name);
  if (existing) { await fs.rm(tmp, { force: true }); return { video: existing, duplicate: true }; }

  await fs.rename(tmp, dest);
  const info = await inspect(dest, id);
  return updateLibrary(doc => {
    const col = collectionId && doc.collections.some(c => c.id === collectionId) ? collectionId : null;
    const video = makeVideo(id, fileName, size, name, info, { kind: "upload", url: "", author: "" }, col);
    doc.videos.unshift(video);
    return { video, duplicate: false };
  });
}

/** Hard link (no extra disk space); falls back to a copy across file systems. */
async function linkOrCopy(src: string, dest: string) {
  try {
    await fs.link(src, dest);
  } catch {
    await fs.copyFile(src, dest);
  }
}

/** Adds project videos to the library. Returns asset id → library id (also for ones already there). */
export async function saveFromProject(projectId: string, assetIds: string[], collectionId: string | null): Promise<{ links: Record<ID, ID>; added: number }> {
  const project = await readProject(projectId);
  const links: Record<ID, ID> = {};
  const lib = await readLibrary();
  let added = 0;
  for (const assetId of assetIds.slice(0, 200)) {
    const a = project.assets.find(x => x.id === assetId);
    if (!a || a.kind !== "video") continue;
    if (a.libraryId && lib.videos.some(v => v.id === a.libraryId)) { links[a.id] = a.libraryId; continue; }
    const same = lib.videos.find(v => v.size === a.size && v.originalName === a.name);
    if (same) { links[a.id] = same.id; continue; }
    const f = await findFile(projectId, a.id);
    if (!f) continue;
    const ext = extOf(f.filePath) || "mp4";
    if (!VIDEO_EXT.has(ext)) continue;
    const id = randomUUID();
    const fileName = `${id}.${ext}`;
    await fs.mkdir(filesDir(), { recursive: true });
    const dest = path.join(filesDir(), fileName);
    await linkOrCopy(f.filePath, dest);
    const info = await inspect(dest, id);
    const video = await updateLibrary(doc => {
      const col = collectionId && doc.collections.some(c => c.id === collectionId) ? collectionId : null;
      const v = makeVideo(id, fileName, f.size, a.name, info, { kind: "project", url: "", author: "" }, col);
      if (a.tags.includes("stock")) v.license = "stock";
      v.tags = a.tags.filter(t => t !== "generated").slice(0, 30);
      v.notes = a.notes.slice(0, 4000);
      doc.videos.unshift(v);
      return v;
    });
    lib.videos.unshift(video);
    links[a.id] = video.id;
    added++;
  }
  return { links, added };
}

/** Links library videos into a project's files folder and returns their new asset records (the client adds them). */
export async function importToProject(projectId: string, videoIds: string[]): Promise<Asset[]> {
  await readProject(projectId); // 404 if the project is gone
  const doc = await readLibrary();
  const assets: Asset[] = [];
  const projectFiles = path.join(dataRoot(), "projects", projectId, "files");
  await fs.mkdir(projectFiles, { recursive: true });
  for (const vid of [...new Set(videoIds)].slice(0, 200)) {
    const v = findVideo(doc, vid);
    const src = libraryFilePath(v);
    if (!existsSync(src)) throw new StorageError(`The file of “${v.title}” is missing from the library folder.`, 404);
    const id = randomUUID();
    const fileName = `${id}.${extOf(v.fileName) || "mp4"}`;
    await linkOrCopy(src, path.join(projectFiles, fileName));
    const name = v.originalName && extOf(v.originalName) ? v.originalName : `${v.title}.${extOf(v.fileName)}`;
    assets.push({
      id, name, kind: assetKindFromMime(v.mimeType), mimeType: v.mimeType, size: v.size, fileName,
      tags: [...new Set(["library", ...(v.license === "stock" ? ["stock"] : []), ...v.tags])].slice(0, 30),
      notes: v.notes, createdAt: nowIso(), libraryId: v.id,
    });
  }
  return assets;
}

/* ------------------------------------------------------------------- editing */

export async function editVideo(id: string, edit: LibraryVideoEdit): Promise<LibraryVideo> {
  return updateLibrary(doc => {
    const v = findVideo(doc, id);
    if (typeof edit.title === "string") v.title = edit.title.trim().slice(0, 200) || v.title;
    if (edit.collectionId === null || (typeof edit.collectionId === "string" && doc.collections.some(c => c.id === edit.collectionId))) v.collectionId = edit.collectionId;
    if (Array.isArray(edit.tags)) v.tags = parseTags(edit.tags.filter(t => typeof t === "string").join(","));
    if (typeof edit.notes === "string") v.notes = edit.notes.slice(0, 4000);
    if (typeof edit.license === "string" && LICENSES.some(l => l.id === edit.license)) v.license = edit.license;
    if (typeof edit.sourceUrl === "string") {
      const u = edit.sourceUrl.trim();
      if (u && !/^https?:\/\/\S+$/i.test(u)) throw new StorageError("The source link must start with http:// or https://", 400);
      v.source.url = u.slice(0, 2000);
    }
    if (typeof edit.author === "string") v.source.author = edit.author.trim().slice(0, 200);
    v.updatedAt = nowIso();
    return v;
  });
}

/** Moves several videos to a collection (null = unsorted). */
export async function moveVideos(ids: string[], collectionId: string | null): Promise<number> {
  return updateLibrary(doc => {
    if (collectionId && !doc.collections.some(c => c.id === collectionId)) throw new StorageError("That collection no longer exists.", 404);
    const set = new Set(ids);
    let n = 0;
    for (const v of doc.videos) if (set.has(v.id)) { v.collectionId = collectionId; v.updatedAt = nowIso(); n++; }
    return n;
  });
}

/** Removes videos from the library (projects that use them keep their own copy). */
export async function deleteVideos(ids: string[]): Promise<number> {
  const removed = await updateLibrary(doc => {
    const set = new Set(ids);
    const gone = doc.videos.filter(v => set.has(v.id));
    doc.videos = doc.videos.filter(v => !set.has(v.id));
    return gone;
  });
  for (const v of removed) {
    await fs.rm(libraryFilePath(v), { force: true });
    for (const name of [v.thumb, ...v.scans.flatMap(s => s.scenes.flatMap(x => x.frames))]) {
      const p = name ? libraryFramePath(name) : null;
      if (p) await fs.rm(p, { force: true });
    }
  }
  return removed.length;
}

export async function createCollection(name: string): Promise<LibraryCollection> {
  const clean = name.trim().slice(0, 80);
  if (!clean) throw new StorageError("Give the collection a name.", 400);
  return updateLibrary(doc => {
    if (doc.collections.some(c => c.name.toLowerCase() === clean.toLowerCase())) throw new StorageError(`There is already a collection called “${clean}”.`, 409);
    const c = { id: newId(), name: clean, createdAt: nowIso() };
    doc.collections.push(c);
    return c;
  });
}

export async function renameCollection(id: string, name: string): Promise<LibraryCollection> {
  const clean = name.trim().slice(0, 80);
  if (!clean) throw new StorageError("Give the collection a name.", 400);
  return updateLibrary(doc => {
    const c = doc.collections.find(x => x.id === id);
    if (!c) throw new StorageError("That collection no longer exists.", 404);
    if (doc.collections.some(x => x.id !== id && x.name.toLowerCase() === clean.toLowerCase())) throw new StorageError(`There is already a collection called “${clean}”.`, 409);
    c.name = clean;
    return c;
  });
}

/** Deletes a collection; its videos become unsorted (never deleted). */
export async function deleteCollection(id: string): Promise<void> {
  await updateLibrary(doc => {
    doc.collections = doc.collections.filter(c => c.id !== id);
    for (const v of doc.videos) if (v.collectionId === id) v.collectionId = null;
  });
}

/* ----------------------------------------------------- scene scan cache (Story Cuts) */

/** A cached whole-video scan at this threshold, if one exists and covers `limit` scenes. */
export async function cachedScan(videoId: string, threshold: number, limit: number): Promise<LibraryScan | null> {
  const doc = await readLibrary();
  const v = doc.videos.find(x => x.id === videoId);
  const s = v?.scans.find(x => x.threshold === threshold);
  if (!s || (s.truncated && s.limit < limit)) return null;
  if (s.scenes.some(sc => sc.frames.some(f => !existsSync(path.join(framesDir(), f))))) return null; // frames were cleaned up
  return s;
}

/** Copies a cached keyframe to `dest` (a project's frames folder). */
export async function copyLibraryFrame(name: string, dest: string): Promise<boolean> {
  const p = libraryFramePath(name);
  if (!p) return false;
  try { await fs.copyFile(p, dest); return true; } catch { return false; }
}

/** Saves a whole-video scan; `frames` are absolute paths of the project's keyframes (copied in). */
export async function storeScan(videoId: string, scan: { threshold: number; limit: number; truncated: boolean; scenes: { start: number; end: number; framePaths: string[]; description: string }[] }): Promise<void> {
  const doc = await readLibrary();
  if (!doc.videos.some(v => v.id === videoId)) return;
  await fs.mkdir(framesDir(), { recursive: true });
  const scenes: LibraryScene[] = [];
  for (const s of scan.scenes) {
    const frames: string[] = [];
    for (const fp of s.framePaths) {
      const name = `scan-${randomUUID()}.jpg`;
      try { await fs.copyFile(fp, path.join(framesDir(), name)); frames.push(name); } catch { /* skip */ }
    }
    scenes.push({ start: s.start, end: s.end, frames, description: s.description });
  }
  const dropped = await updateLibrary(d => {
    const v = d.videos.find(x => x.id === videoId);
    if (!v) return scenes.flatMap(s => s.frames);
    const old = v.scans.filter(x => x.threshold === scan.threshold);
    v.scans = [{ threshold: scan.threshold, limit: scan.limit, truncated: scan.truncated, scenes, createdAt: nowIso() }, ...v.scans.filter(x => x.threshold !== scan.threshold)];
    const over = v.scans.slice(MAX_SCANS);
    v.scans = v.scans.slice(0, MAX_SCANS);
    return [...old, ...over].flatMap(x => x.scenes.flatMap(s => s.frames));
  });
  for (const name of dropped) { const p = libraryFramePath(name); if (p) await fs.rm(p, { force: true }); }
}

/** Writes scene descriptions back to every cached scan of the video with a scene at the same time range. */
export async function storeDescriptions(videoId: string, items: { start: number; end: number; description: string }[]): Promise<void> {
  if (!items.length) return;
  const doc = await readLibrary();
  if (!doc.videos.some(v => v.id === videoId)) return;
  await updateLibrary(d => {
    const v = d.videos.find(x => x.id === videoId);
    if (!v) return;
    for (const scan of v.scans) for (const sc of scan.scenes) {
      const hit = items.find(i => Math.abs(i.start - sc.start) < 0.01 && Math.abs(i.end - sc.end) < 0.01);
      if (hit && hit.description.trim()) sc.description = hit.description.trim().slice(0, 800);
    }
  });
}

/* ------------------------------------------------------------- downloads */

/** The library video already downloaded from this page (any link form of the same video). */
export async function videoForUrl(url: string): Promise<LibraryVideo | null> {
  const key = footageKey(url);
  return (await readLibrary()).videos.find(v => v.source.url && footageKey(v.source.url) === key) ?? null;
}

/** Moves a finished download into the library. */
export async function addDownloaded(filePath: string, meta: { title: string; author: string; url: string; license: LibraryVideo["license"]; collectionId: ID | null; tags: string[] }): Promise<LibraryVideo> {
  const ext = extOf(filePath);
  if (!VIDEO_EXT.has(ext)) { await fs.rm(filePath, { force: true }); throw new StorageError(`The download is a .${ext} file, not a video the library can use.`, 400); }
  const id = randomUUID();
  const fileName = `${id}.${ext}`;
  await fs.mkdir(filesDir(), { recursive: true });
  const dest = path.join(filesDir(), fileName);
  await fs.rename(filePath, dest).catch(async () => { await fs.copyFile(filePath, dest); await fs.rm(filePath, { force: true }); });
  const { size } = await fs.stat(dest);
  const info = await inspect(dest, id);
  return updateLibrary(doc => {
    const col = meta.collectionId && doc.collections.some(c => c.id === meta.collectionId) ? meta.collectionId : null;
    const v = makeVideo(id, fileName, size, `${meta.title || "video"}.${ext}`, info, { kind: "download", url: meta.url, author: meta.author }, col);
    if (meta.title) v.title = meta.title.slice(0, 200);
    v.license = meta.license;
    v.tags = parseTags(meta.tags.join(","));
    doc.videos.unshift(v);
    return v;
  });
}

/** Scratch folder for downloads in progress. */
export const downloadTempDir = () => path.join(root(), "tmp");
