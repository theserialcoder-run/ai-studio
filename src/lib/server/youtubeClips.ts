// YouTube clips for weak Story Cut lines (script mode). Server-only.
// Per line: the AI writes a search → yt-dlp finds a few videos → their storyboards (YouTube's seek-bar
// thumbnails, no video download) go to the vision model, which picks the video and the second that shows the
// line → only that piece (~line length + a few seconds) is downloaded in HD and becomes the line's clip.
// Rights: a standard-licence YouTube video stays its owner's. The UI says so; CC-only is a choice.
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Asset, StoryCut, StoryCutLine, StoryCutSegment } from "../types";
import { ProviderError, throwIfAborted } from "./ai/http";
import { activeLlm, chat } from "./ai/llm";
import { cropImage, extractFrame, probe } from "./media";
import { secondsFor } from "./stock";
import { projectCacheDir, saveGeneratedFileFromPath } from "./storage";
import { downloadSection, downloadSheet, searchYoutube, videoInfo, ytdlpStatus, type VideoInfo } from "./ytdlp";

const MAX_LINES = 40;
const CANDIDATES = 3; // videos looked at per line
const TILES = 12; // storyboard thumbnails per video sent to the AI
const MIN_VIDEO = 5, MAX_VIDEO = 40 * 60; // seconds
const LEAD = 1; // seconds before the chosen moment
/** Extra seconds downloaded before and after each clip, so it can be extended in the edit. */
const HANDLE = 5;

const QUERY_SYSTEM = `You find short clips on YouTube for lines of a narrated YouTube video whose own footage doesn't show them.
You get the whole script (for its topic and tone) and the numbered lines that need a clip.
For each numbered line write "query": 3–7 words to search YouTube for a video in which that moment is literally visible.
- Search for what the line MEANS, never word by word: "drop a slightly too honest joke in the group chat" → "guy laughing while texting friends"; "regret being born" → "man cringing embarrassed"; "your brain attacks you at 3 AM" → "man lying awake at night anxious".
- Prefer searches that find real footage of people (film scenes, b-roll, vlogs, sketches), not talking heads, slideshows, lyric videos, tutorials or news anchors.
- Vary neighbouring queries.
Return JSON only: {"lines":[{"line":<number>,"query":"…"}]}`;

const PICK_SYSTEM = `You choose a moment from YouTube videos to show while a line of narration is spoken.
You see thumbnails from up to ${CANDIDATES} videos lettered A, B, C. Each thumbnail is labelled with its video letter and time in seconds.
1. "subject": in a few words, what the line MEANS (read idioms by meaning: "drop a joke" = telling a joke).
2. Pick the video and the thumbnail time where the picture shows that subject best. A picture that only shares a word with the line but shows a different activity does NOT fit.
3. "shows": what the chosen thumbnail actually shows.
4. "fit": "good" if it clearly shows the subject, "loose" if it is related, "poor" if nothing fits. Avoid thumbnails with big on-screen text, logos, title cards, or a person talking to the camera.
Return JSON only: {"subject":"…","pick":"A","time":<seconds>,"shows":"…","fit":"good"}`;

export interface YoutubeClipsResult { lines: StoryCutLine[]; segments: StoryCutSegment[]; assets: Asset[]; notes: string }

function parseJsonObject(text: string): Record<string, unknown> {
  const m = text.match(/\{[\s\S]*\}/);
  try { return m ? JSON.parse(m[0]) as Record<string, unknown> : {}; } catch { return {}; }
}

function keywords(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(w => w.length > 3).slice(0, 6).join(" ");
}

/** Cuts evenly spread thumbnails out of a video's storyboard sheets. */
async function storyboardTiles(info: VideoInfo, dir: string, prefix: string, signal?: AbortSignal): Promise<{ path: string; time: number }[]> {
  const sb = info.storyboard;
  if (!sb) return [];
  const perSheet = sb.rows * sb.columns;
  const step = 1 / sb.fps;
  const total = Math.max(1, Math.min(sb.sheets.length * perSheet, Math.floor(info.duration / step) || sb.sheets.length * perSheet));
  const picks = [...new Set(Array.from({ length: Math.min(TILES, total) }, (_, i) => Math.floor((i + 0.5) * total / Math.min(TILES, total))))];
  const sheetFiles = new Map<number, string>();
  const out: { path: string; time: number }[] = [];
  for (const j of picks) {
    throwIfAborted(signal);
    const s = Math.floor(j / perSheet);
    if (s >= sb.sheets.length) continue;
    if (!sheetFiles.has(s)) {
      const f = path.join(dir, `${prefix}-sheet${s}.jpg`);
      try { await downloadSheet(sb.sheets[s], f, signal); } catch (e) { if (signal?.aborted) throw e; continue; }
      sheetFiles.set(s, f);
    }
    const k = j % perSheet;
    const tile = path.join(dir, `${prefix}-t${j}.jpg`);
    try {
      await cropImage(sheetFiles.get(s)!, (k % sb.columns) * sb.width, Math.floor(k / sb.columns) * sb.height, sb.width, sb.height, tile, signal);
      out.push({ path: tile, time: Math.round(j * step) });
    } catch (e) { if (signal?.aborted) throw e; }
  }
  return out;
}

/**
 * Gives weak lines a short YouTube clip. `save` keeps partial results. Lines where no video fits stay as
 * they are (reported as missing) instead of getting a forced match.
 */
export async function youtubeClipsForLines(projectId: string, cut: StoryCut, lineIds: string[], ccOnly: boolean, progress: (m: string) => void, save: (r: YoutubeClipsResult) => Promise<void>, signal?: AbortSignal): Promise<YoutubeClipsResult> {
  const status = await ytdlpStatus();
  if (!status.ok) throw new ProviderError(status.message, 400);
  if (!activeLlm()) throw new ProviderError("Choosing YouTube clips needs the AI (it looks at the thumbnails). Set GEMINI_API_KEY in .env.local, then restart Wonderboy.", 400);
  const targets = cut.lines.filter(l => lineIds.includes(l.id) && l.text.trim()).slice(0, MAX_LINES);
  const result: YoutubeClipsResult = { lines: [], segments: [], assets: [], notes: "" };
  if (!targets.length) return result;

  // 1. Searches for all lines at once, with the whole script as context.
  progress(`Writing YouTube searches for ${targets.length} line${targets.length === 1 ? "" : "s"}…`);
  const queries = new Map<string, string>(targets.map(l => [l.id, keywords(l.text)]));
  const r = await chat({
    system: QUERY_SYSTEM, json: true, maxTokens: 2048, onRetry: progress, signal, judge: true,
    messages: [{ role: "user", content: `SCRIPT:\n${cut.script.trim().slice(0, 15000)}\n\nLINES THAT NEED A CLIP:\n${targets.map((l, i) => `${i + 1}. ${l.text.trim()}`).join("\n")}` }],
  });
  for (const row of Array.isArray(parseJsonObject(r.text).lines) ? parseJsonObject(r.text).lines as { line?: unknown; query?: unknown }[] : []) {
    const target = targets[Number(row.line) - 1];
    const q = typeof row.query === "string" ? row.query.replace(/[^\p{L}\p{N}\s'-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 100) : "";
    if (target && q) queries.set(target.id, q);
  }

  const work = path.join(projectCacheDir(projectId), "youtube", randomUUID());
  const framesDir = path.join(projectCacheDir(projectId), "frames");
  await fs.mkdir(work, { recursive: true });
  await fs.mkdir(framesDir, { recursive: true });
  const usedVideos = new Set<string>();
  const missing: string[] = [];
  let stopped = "";
  try {
    for (const [i, line] of targets.entries()) {
      throwIfAborted(signal);
      const query = queries.get(line.id) || keywords(line.text);
      const tag = `Line ${i + 1} of ${targets.length}`;
      try {
        // 2. Search; prefer videos not used yet.
        progress(`${tag}: searching YouTube for “${query}”…`);
        const found = (await searchYoutube(query, { limit: 8, ccOnly, signal }))
          .filter(c => !c.duration || (c.duration >= MIN_VIDEO && c.duration <= MAX_VIDEO));
        const pool = [...found.filter(c => !usedVideos.has(c.id)), ...found.filter(c => usedVideos.has(c.id))].slice(0, CANDIDATES);
        if (!pool.length) { missing.push(`${i + 1}`); continue; }

        // 3. Storyboards → the vision model picks the video and the second.
        const infos: VideoInfo[] = [];
        const images: { mimeType: string; data: string }[] = [];
        const text: string[] = [];
        for (const c of pool) {
          throwIfAborted(signal);
          progress(`${tag}: looking at “${c.title.slice(0, 60)}”…`);
          let info: VideoInfo;
          try { info = await videoInfo(c.url, signal); } catch (e) { if (signal?.aborted) throw e; continue; }
          const letter = String.fromCharCode(65 + infos.length);
          const tiles = await storyboardTiles(info, work, `${i}-${letter}`, signal);
          if (!tiles.length) continue;
          infos.push(info);
          const first = images.length + 1;
          for (const t of tiles) images.push({ mimeType: "image/jpeg", data: (await fs.readFile(t.path)).toString("base64") });
          text.push(`${letter}: “${info.title.slice(0, 120)}” (${Math.round(info.duration)} s): ${tiles.map((t, k) => `image ${first + k} at ${t.time} s`).join(", ")}`);
        }
        if (!infos.length) { missing.push(`${i + 1}`); continue; }
        const need = Math.max(3, secondsFor(line.text, cut.voice.speed));
        const answer = await chat({
          system: PICK_SYSTEM, json: true, maxTokens: 4096, onRetry: progress, signal, judge: true,
          messages: [{ role: "user", content: `LINE (the narrator needs ${need.toFixed(1)} s): "${line.text.trim()}"\n\nThe images below are in order.\n${text.join("\n")}`, images }],
        });
        const a = parseJsonObject(answer.text);
        const k = typeof a.pick === "string" ? a.pick.trim().toUpperCase().charCodeAt(0) - 65 : -1;
        const info = infos[k];
        if (!info || a.fit === "poor" || (a.fit !== "good" && a.fit !== "loose")) { missing.push(`${i + 1}`); continue; }
        const at = Math.max(0, Math.min(Number(a.time) || 0, Math.max(0, info.duration - need)));

        // 4. Download only that piece.
        // With HANDLE seconds before and after the moment, so the edit (e.g. in Kdenlive) can extend the clip.
        progress(`${tag}: downloading ${Math.ceil(need + 3 + LEAD + 2 * HANDLE)} s of “${info.title.slice(0, 50)}”…`);
        const from = Math.max(0, at - LEAD - HANDLE);
        const file = await downloadSection(info.url, from, Math.min(info.duration || at + need + 3 + HANDLE, at + need + 3 + HANDLE), 1080, work, signal);
        const p = await probe(file, signal);
        // The scene itself: from LEAD before the moment to 3 s after the voice (inside the downloaded piece).
        const sceneStart = Math.max(0, at - LEAD - from);
        const sceneEnd = Math.max(sceneStart + 1, Math.min(p.duration, at + need + 3 - from));
        const licence = /creative commons/i.test(info.license) ? "cc" : "copyrighted";
        const thumb = `yt-${randomUUID()}.jpg`;
        await extractFrame(file, Math.min(sceneStart + LEAD, p.duration / 2), path.join(framesDir, thumb), signal).catch(() => {});
        const asset = await saveGeneratedFileFromPath(projectId, file, "video/mp4", `YouTube ${info.id} at ${Math.round(at)}s - ${info.title.slice(0, 50)}`.replace(/[\\/:*?"<>|]/g, "-"));
        asset.tags = ["online-clip", "youtube", licence];
        asset.notes = `${Math.round(p.duration)} s from “${info.title}” by ${info.author || "unknown"} (${info.url}&t=${Math.round(from)}s), search “${query}”. `
          + (licence === "cc" ? `Licence: ${info.license}: credit the creator in your description.` : "Standard YouTube licence: the owner keeps all rights. Using it can bring a Content ID claim or a reused-content review.");
        const segment: StoryCutSegment = {
          id: randomUUID(), assetId: asset.id, start: sceneStart, end: sceneEnd,
          frames: [thumb], description: `YouTube: ${typeof a.shows === "string" ? a.shows.slice(0, 200) : query} (“${info.title.slice(0, 80)}”, ${info.author})`, narration: "", skip: false,
        };
        usedVideos.add(`yt:${info.id}`);
        result.assets.push(asset);
        result.segments.push(segment);
        const updated: StoryCutLine = {
          ...line, sceneId: segment.id, offset: Math.min(LEAD, Math.max(0, sceneEnd - sceneStart - need)), fit: "", query,
          options: [segment.id, ...(line.sceneId ? [line.sceneId] : []), ...line.options.filter(o => o !== line.sceneId)].slice(0, 5),
        };
        delete updated.fitNote;
        result.lines.push(updated);
        result.notes = `${result.lines.length} of ${targets.length} lines done.`;
        await save(result);
      } catch (e) {
        if (signal?.aborted) throw e;
        if (!result.lines.length) throw e;
        stopped = ` Stopped at line ${i + 1}: ${e instanceof Error ? e.message : String(e)} Resume continues with the lines not done.`;
        break;
      }
    }
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
  const copyrighted = result.assets.filter(a => a.tags.includes("copyrighted")).length;
  result.notes = `Added ${result.lines.length} YouTube clip${result.lines.length === 1 ? "" : "s"} (searches by ${r.provider}; the AI chose the moment from each video's thumbnails).`
    + (missing.length ? ` Nothing fitting for line${missing.length === 1 ? "" : "s"} ${missing.join(", ")}: try stock or an AI picture there.` : "")
    + (copyrighted ? ` ${copyrighted} clip${copyrighted === 1 ? " is" : "s are"} under YouTube's standard licence (owner's rights; see each clip's notes).` : "")
    + " The old scene stays as an alternative; run “Check clips with AI” to rate them."
    + stopped;
  return result;
}
