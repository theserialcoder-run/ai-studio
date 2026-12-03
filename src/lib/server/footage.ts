// Online footage for Story Cuts and the Video Library: AI search plan → YouTube / Internet Archive search →
// downloads (one at a time) into the Video Library. Server-only.
//
// Records: data/library/downloads.json (server-owned). Nothing is downloaded without the user choosing it.
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { nowIso } from "../projectModel";
import { DOWNLOAD_QUALITIES, footageKey, type DownloadRecord, type DownloadView, type FootageCandidate, type FootageLicense } from "../library";
import type { ID } from "../types";
import { ProviderError, throwIfAborted } from "./ai/http";
import { activeLlm, chat } from "./ai/llm";
import { addDownloaded, downloadTempDir, videoForUrl } from "./library";
import { processState } from "./processState";
import { dataRoot, readProject, StorageError, withLock, writeAtomic } from "./storage";
import { downloadArchive, downloadVideo, searchArchive, searchYoutube, ytdlpStatus } from "./ytdlp";

const MAX_RECORDS = 60;
const file = () => path.join(dataRoot(), "library", "downloads.json");
const LOCK = "library-downloads";

const live = processState("footageDownloads", () => new Map<ID, { message: string; fraction: number; child: ChildProcess | null; abort: AbortController; cancelled: boolean }>());
const queue = processState("footageQueue", () => ({ chain: Promise.resolve() as Promise<unknown> }));
const searching = processState("footageSearching", () => ({ n: 0 }));

/* ------------------------------------------------------------------- records */

async function readRecords(): Promise<DownloadRecord[]> {
  try {
    const list = JSON.parse(await fs.readFile(file(), "utf8"));
    return Array.isArray(list) ? list as DownloadRecord[] : [];
  } catch {
    return [];
  }
}

async function updateRecords<T>(fn: (list: DownloadRecord[]) => T): Promise<T> {
  return withLock(LOCK, async () => {
    const list = await readRecords();
    const out = fn(list);
    await fs.mkdir(path.dirname(file()), { recursive: true });
    await writeAtomic(file(), JSON.stringify(list.slice(0, MAX_RECORDS), null, 2));
    return out;
  });
}

const patch = (id: ID, changes: Partial<DownloadRecord>) => updateRecords(list => { const r = list.find(x => x.id === id); if (r) Object.assign(r, changes); });

export async function listDownloads(): Promise<DownloadView[]> {
  const list = await readRecords();
  const stale = list.filter(r => (r.status === "running" || r.status === "queued") && !live.has(r.id));
  if (stale.length) {
    const msg = "Stopped because the Wonderboy server was closed or restarted. Press Retry.";
    await updateRecords(cur => { for (const r of cur) if (stale.some(s => s.id === r.id)) Object.assign(r, { status: "failed", error: msg, finishedAt: nowIso() }); });
    for (const r of stale) Object.assign(r, { status: "failed", error: msg });
  }
  return list.map(r => ({ ...r, progress: live.get(r.id)?.message ?? null, fraction: live.get(r.id)?.fraction ?? null }));
}

/* ------------------------------------------------------------------ download */

const toLibraryLicense = (l: FootageLicense) => (l === "cc" ? "cc" : l === "public-domain" ? "public-domain" : l === "copyrighted" ? "copyrighted" : "unknown");

export interface DownloadItem { url: string; title?: string; thumb?: string; author?: string; license?: FootageLicense; query?: string }

/** Queues downloads (explicit user action). Videos already in the library finish at once without downloading. */
export async function startDownloads(body: { items?: unknown; maxHeight?: unknown; collectionId?: unknown; projectId?: unknown; cutId?: unknown }): Promise<DownloadRecord[]> {
  const items = (Array.isArray(body.items) ? body.items : []).filter((i): i is DownloadItem => !!i && typeof i === "object" && typeof (i as DownloadItem).url === "string").slice(0, 30);
  if (!items.length) throw new ProviderError("Choose at least one video to download.", 400);
  for (const i of items) if (!/^https?:\/\/\S+$/i.test(i.url.trim())) throw new ProviderError(`Not a web link: ${i.url.slice(0, 100)}`, 400);
  if (items.some(i => !footageKey(i.url.trim()).startsWith("ia:"))) {
    const status = await ytdlpStatus();
    if (!status.installed) throw new ProviderError(status.message, 400);
  }
  const maxHeight = DOWNLOAD_QUALITIES.includes(Number(body.maxHeight) as (typeof DOWNLOAD_QUALITIES)[number]) ? Number(body.maxHeight) : 1080;
  const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : null;
  if (projectId) await readProject(projectId);
  const cutId = projectId && typeof body.cutId === "string" ? body.cutId : null;
  const collectionId = typeof body.collectionId === "string" && body.collectionId ? body.collectionId : null;
  const lic = (l: unknown): FootageLicense => (l === "cc" || l === "public-domain" || l === "copyrighted" ? l : "unknown");

  const records: DownloadRecord[] = items.map(i => ({
    id: randomUUID(), url: i.url.trim(), title: String(i.title ?? "").slice(0, 300) || i.url.trim(), thumb: /^https:\/\/\S+$/.test(String(i.thumb ?? "")) ? String(i.thumb) : "",
    author: String(i.author ?? "").slice(0, 200), license: lic(i.license), maxHeight, collectionId, projectId, cutId,
    status: "queued", error: null, videoId: null, createdAt: nowIso(), finishedAt: null,
  }));
  await updateRecords(list => { list.unshift(...records); });
  for (const [n, r] of records.entries()) {
    const query = String(items[n].query ?? "").slice(0, 80);
    live.set(r.id, { message: "Waiting for the previous download…", fraction: 0, child: null, abort: new AbortController(), cancelled: false });
    queue.chain = queue.chain.then(() => runDownload(r, query));
  }
  return records;
}

async function runDownload(rec: DownloadRecord, query: string) {
  const state = live.get(rec.id);
  if (!state || state.cancelled) { live.delete(rec.id); return; }
  const tmp = path.join(downloadTempDir(), rec.id);
  try {
    const existing = await videoForUrl(rec.url);
    if (existing) {
      await patch(rec.id, { status: "succeeded", videoId: existing.id, title: existing.title, error: null, finishedAt: nowIso() });
      return;
    }
    await patch(rec.id, { status: "running" });
    const onProgress = (fraction: number, message: string) => { state.fraction = fraction; state.message = message; };
    const key = footageKey(rec.url);
    let d;
    if (key.startsWith("ia:")) {
      d = await downloadArchive(key.slice(3), rec.maxHeight, tmp, onProgress, state.abort.signal); // archive.org's own API: no yt-dlp needed
    } else {
      const status = await ytdlpStatus();
      if (!status.installed) throw new ProviderError(status.message, 400);
      state.message = "Starting yt-dlp…";
      d = await downloadVideo(rec.url, rec.maxHeight, tmp, onProgress, c => { state.child = c; });
    }
    if (state.cancelled) throw new ProviderError("Cancelled.", 499);
    state.message = "Adding it to the Video Library (thumbnail, length)…";
    // YouTube marks CC videos with a licence text; everything else there is the uploader's (standard licence).
    const license = /creative commons/i.test(d.license) ? "cc" : rec.license === "unknown" && /youtube\.com|youtu\.be/.test(rec.url) ? "copyrighted" : toLibraryLicense(rec.license);
    const video = await addDownloaded(d.filePath, {
      title: d.title || rec.title, author: d.author || rec.author, url: d.url || rec.url, license, collectionId: rec.collectionId,
      tags: query ? [query] : [],
    });
    await patch(rec.id, { status: "succeeded", videoId: video.id, title: video.title, error: null, finishedAt: nowIso() });
  } catch (e) {
    const cancelled = state.cancelled;
    const message = cancelled ? "Cancelled." : e instanceof ProviderError || e instanceof StorageError ? e.message : `Unexpected error: ${e instanceof Error ? e.message : String(e)}`;
    if (!cancelled && !(e instanceof ProviderError) && !(e instanceof StorageError)) console.error(e);
    await patch(rec.id, { status: cancelled ? "cancelled" : "failed", error: message, finishedAt: nowIso() }).catch(() => {});
  } finally {
    live.delete(rec.id);
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

export async function cancelDownload(id: string): Promise<void> {
  const s = live.get(id);
  if (!s) throw new ProviderError("That download isn't running.", 404);
  s.cancelled = true;
  s.message = "Cancelling…";
  s.child?.kill("SIGTERM");
  s.abort.abort();
  const rec = (await readRecords()).find(r => r.id === id);
  if (rec?.status === "queued") await patch(id, { status: "cancelled", error: "Cancelled.", finishedAt: nowIso() });
}

/** Retry a failed/cancelled download with the same settings. */
export async function retryDownload(id: string): Promise<DownloadRecord[]> {
  const rec = (await readRecords()).find(r => r.id === id);
  if (!rec) throw new ProviderError("That download is no longer in the list.", 404);
  await updateRecords(list => { const i = list.findIndex(r => r.id === id); if (i >= 0) list.splice(i, 1); });
  return startDownloads({ items: [{ url: rec.url, title: rec.title, thumb: rec.thumb, author: rec.author, license: rec.license }], maxHeight: rec.maxHeight, collectionId: rec.collectionId, projectId: rec.projectId, cutId: rec.cutId });
}

/* -------------------------------------------------------------------- search */

/** Searches the chosen sites for one query. Errors from one site don't hide the other's results. */
export async function searchFootage(body: { query?: unknown; youtube?: unknown; archive?: unknown; ccOnly?: unknown; limit?: unknown }, signal?: AbortSignal): Promise<{ results: FootageCandidate[]; errors: string[] }> {
  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) throw new ProviderError("Type what to search for.", 400);
  const limit = Math.min(20, Math.max(3, Number(body.limit) || 8));
  const useYt = body.youtube !== false, useIa = body.archive === true;
  if (!useYt && !useIa) throw new ProviderError("Choose YouTube and/or the Internet Archive.", 400);
  if (searching.n >= 2) throw new ProviderError("Two searches are already running. Wait a moment.", 429);
  searching.n++;
  try {
    const errors: string[] = [];
    const [yt, ia] = await Promise.all([
      useYt ? searchYoutube(query, { limit, ccOnly: body.ccOnly === true, signal }).catch(e => { if (signal?.aborted) throw e; errors.push(e instanceof Error ? e.message : String(e)); return []; }) : [],
      useIa ? searchArchive(query, Math.min(limit, 8), signal).catch(e => { if (signal?.aborted) throw e; errors.push(e instanceof Error ? e.message : String(e)); return []; }) : [],
    ]);
    throwIfAborted(signal);
    return { results: [...yt, ...ia], errors };
  } finally {
    searching.n--;
  }
}

/* --------------------------------------------------------------- search plan */

const PLAN_SYSTEM = `You find real footage on YouTube and the Internet Archive for a narrated YouTube video.
You get the creator's narration script and, optionally, notes about the footage they want (films, genres, styles, places, links).
Write 3–8 search queries for videos that contain real scenes showing what the script talks about:
- The creator's notes come first: if they ask for a kind of footage (e.g. "Bollywood comedy scenes", "office sitcom", "1950s cartoons"), every query follows it.
- Search for what the script MEANS, never word by word, and only for things a viewer SEES (people, places, actions, reactions, moods). Read idioms by meaning: "drop a too honest joke in the group chat" = someone laughing while texting friends. Never search for sounds or music.
- Aim for videos full of people acting out moments: film or TV scenes, comedy sketches, short films, vlogs, cinematic b-roll of everyday life.
- Never add "stock footage", "free stock video", "no copyright" or "compilation": on YouTube those find title cards, watermarks and videos about stock sites. Avoid tutorials, reviews, reaction videos, news and talking heads.
- Each query is 3–7 words, phrased like a real video title ("awkward first date movie scene", "guy texting nervously at night short film").
- If the notes or the script's [bracket notes] name specific films, shows or videos, add a search for each by name.
- Order them by how much of the script they cover, most first.
Return JSON only: {"searches":[{"query":"…","why":"which part of the script it covers, in a few words"}]}`;

/** "(Clips: castle at night, Nosferatu walking)" → ["castle at night", "Nosferatu walking"]; names are kept (YouTube has them). */
function bracketQueries(script: string): string[] {
  const out: string[] = [];
  for (const m of script.matchAll(/\[([^\]]*)\]|\(([^)]*)\)/g)) {
    const note = (m[1] ?? m[2] ?? "").trim();
    if (!/^(clips?|scenes?|visuals?|b-?roll|footage|video)\s*:/i.test(note)) continue;
    for (const part of note.replace(/^[^:]*:/, "").split(/[,;]/)) {
      const q = part.replace(/[*"“”]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
      if (q.split(" ").length >= 2) out.push(q);
    }
  }
  return out;
}

export async function planSearches(projectId: string, body: { cutId?: unknown; notes?: unknown }, signal?: AbortSignal): Promise<{ searches: { query: string; why: string }[]; links: string[]; by: string }> {
  const project = await readProject(projectId);
  const cut = project.storyCuts.find(c => c.id === body.cutId);
  if (!cut) throw new ProviderError("Story cut not found. Wait for the project to save and try again.", 404);
  const notes = (typeof body.notes === "string" ? body.notes : cut.footageNotes).slice(0, 4000);
  const links = [...new Set([...notes.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map(m => m[0]))].slice(0, 20);
  const notesText = notes.replace(/https?:\/\/\S+/g, " ").trim();
  if (!cut.script.trim() && !notesText) {
    if (links.length) return { searches: [], links, by: "" };
    throw new ProviderError("Paste your script (or write what footage you want) first.", 400);
  }

  const fallback = () => {
    const fromNotes = notesText.split(/\n|;/).map(l => l.trim()).filter(l => l.split(/\s+/).length >= 2 && l.length <= 80);
    const all = [...new Set([...fromNotes, ...bracketQueries(cut.script)])].slice(0, 8);
    return all.map(q => ({ query: q, why: "from your notes" }));
  };

  if (!activeLlm()) {
    const searches = fallback();
    if (!searches.length && !links.length) throw new ProviderError("Planning searches needs the AI (set GEMINI_API_KEY in .env.local, free), or write what footage you want in the notes, one search per line.", 400);
    return { searches, links, by: "your notes (no AI key)" };
  }
  try {
    const prompt = [`SCRIPT:\n${cut.script.slice(0, 20000) || "(none yet)"}`, notesText ? `FOOTAGE NOTES FROM THE CREATOR:\n${notesText}` : ""].filter(Boolean).join("\n\n");
    // Judge mode: never the "lite" fallback (it wrote stock-site searches that found title cards and watermarks).
    const r = await chat({ system: PLAN_SYSTEM, json: true, maxTokens: 2048, signal, judge: true, messages: [{ role: "user", content: prompt }] });
    const t = r.text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    const a = t.indexOf("{"), b = t.lastIndexOf("}");
    const data = JSON.parse(a >= 0 && b > a ? t.slice(a, b + 1) : t) as { searches?: { query?: unknown; why?: unknown }[] };
    const searches = (Array.isArray(data.searches) ? data.searches : [])
      .map(s => ({ query: String(s.query ?? "").replace(/\s+/g, " ").trim().slice(0, 100), why: String(s.why ?? "").trim().slice(0, 200) }))
      .filter(s => s.query).slice(0, 10);
    if (!searches.length) throw new Error("no searches");
    return { searches, links, by: r.provider };
  } catch (e) {
    if (signal?.aborted) throw e;
    const searches = fallback();
    if (searches.length || links.length) return { searches, links, by: `your notes (the AI failed: ${e instanceof Error ? e.message.slice(0, 120) : "error"})` };
    throw e instanceof ProviderError ? e : new ProviderError("The AI couldn't plan searches. Try again, or write your own searches.", 502);
  }
}
