// yt-dlp: search and download footage from YouTube (and the Internet Archive, which it also supports).
// Server-only. Processes are spawned directly (never through a shell) and URLs come after "--",
// so neither can inject options or commands.
//
// Binary order: YTDLP_PATH → data/bin/yt-dlp (installed from the Settings / Story Cuts button) → yt-dlp on PATH.
// YouTube changes often and needs a recent yt-dlp; since late 2025 it also needs a JavaScript runtime,
// for which we pass the Node.js that runs Wonderboy (`--js-runtimes node:<path>`).
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { ProviderError, throwIfAborted } from "./ai/http";
import { dataRoot } from "./storage";
import type { FootageCandidate, YtdlpStatusView } from "../library";

export type { FootageCandidate };

const managedBin = () => path.join(dataRoot(), "bin", "yt-dlp");
const RELEASE_URL = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp"; // official zipapp (needs python3 ≥ 3.9)

function binary(): string {
  const env = (process.env.YTDLP_PATH || "").trim();
  if (env) return env;
  if (existsSync(managedBin())) return managedBin();
  return "yt-dlp";
}

interface RunResult { code: number; stdout: string; stderrTail: string }

function run(args: string[], opts: { timeoutMs: number; onLine?: (line: string) => void; onSpawn?: (c: ChildProcess) => void; signal?: AbortSignal }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    try { throwIfAborted(opts.signal); } catch (e) { reject(e); return; }
    let child: ChildProcess;
    try {
      child = spawn(binary(), args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      reject(e);
      return;
    }
    opts.onSpawn?.(child);
    let stdout = "", stderrTail = "", buf = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs);
    let abortTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      clearTimeout(timer);
      if (abortTimer) clearTimeout(abortTimer);
      opts.signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      child.kill("SIGTERM");
      abortTimer = setTimeout(() => child.kill("SIGKILL"), 3000);
    };
    opts.signal?.addEventListener("abort", abort, { once: true });
    if (opts.signal?.aborted) abort();
    child.stdout!.on("data", (d: Buffer) => {
      const s = d.toString();
      if (stdout.length < 20_000_000) stdout += s;
      if (opts.onLine) {
        buf += s;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        lines.forEach(opts.onLine);
      }
    });
    child.stderr!.on("data", (d: Buffer) => { stderrTail = (stderrTail + d.toString()).slice(-6000); });
    child.on("error", e => { cleanup(); reject(opts.signal?.aborted ? new ProviderError("Cancelled.", 499) : e); });
    child.on("close", code => {
      cleanup();
      if (buf && opts.onLine) opts.onLine(buf);
      if (opts.signal?.aborted) reject(new ProviderError("Cancelled.", 499));
      else resolve({ code: code ?? -1, stdout, stderrTail });
    });
  });
}

/* -------------------------------------------------------------------- status */

/** ok = usable for YouTube; managed = our copy in data/bin; jsRuntime = supports --js-runtimes (needed since late 2025). */
export type YtdlpStatus = YtdlpStatusView;

let cached: { at: number; status: YtdlpStatus } | null = null;

export async function ytdlpStatus(fresh = false): Promise<YtdlpStatus> {
  if (!fresh && cached && Date.now() - cached.at < 10 * 60_000) return cached.status;
  const managed = binary() === managedBin();
  let status: YtdlpStatus;
  try {
    const v = await run(["--version"], { timeoutMs: 30_000 });
    const version = v.stdout.trim().split("\n")[0] ?? "";
    if (v.code !== 0 || !version) throw new Error(v.stderrTail);
    const m = /^(\d{4})\.(\d{2})\.(\d{2})/.exec(version);
    const ageDays = m ? Math.floor((Date.now() - Date.UTC(+m[1], +m[2] - 1, +m[3])) / 86_400_000) : null;
    const help = await run(["--help"], { timeoutMs: 30_000 });
    const jsRuntime = help.stdout.includes("--js-runtimes");
    const old = ageDays !== null && ageDays > 60;
    status = {
      ok: jsRuntime, installed: true, version, ageDays, managed, jsRuntime,
      message: !jsRuntime
        ? `yt-dlp ${version} is too old for YouTube. Press “Install latest yt-dlp”.`
        : old ? `yt-dlp ${version} is ${ageDays} days old. If YouTube downloads fail, press “Update yt-dlp”.` : "",
    };
  } catch {
    status = { ok: false, installed: false, version: "", ageDays: null, managed, jsRuntime: false, message: "yt-dlp is not installed. Press “Install latest yt-dlp” (free, from its official GitHub page)." };
  }
  cached = { at: Date.now(), status };
  return status;
}

/** Downloads the latest official yt-dlp into data/bin (explicit user action). */
export async function installYtdlp(): Promise<YtdlpStatus> {
  const dir = path.dirname(managedBin());
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${managedBin()}.download`;
  let res: Response;
  try {
    res = await fetch(RELEASE_URL, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
  } catch {
    throw new ProviderError("Could not reach github.com to download yt-dlp. Check the internet connection.", 502);
  }
  if (!res.ok) throw new ProviderError(`GitHub answered ${res.status} for the yt-dlp download. Try again later.`, 502);
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length < 500_000 || data.subarray(0, 2).toString() !== "#!") throw new ProviderError("The downloaded yt-dlp doesn't look right, so it wasn't installed.", 502);
  await fs.writeFile(tmp, data, { mode: 0o755 });
  await fs.rename(tmp, managedBin());
  cached = null;
  const s = await ytdlpStatus(true);
  if (!s.installed) throw new ProviderError("yt-dlp was downloaded but doesn't run. It needs python3 (3.9 or newer): sudo apt install python3", 500);
  return s;
}

async function baseArgs(): Promise<string[]> {
  const s = await ytdlpStatus();
  if (!s.installed) throw new ProviderError(s.message, 400);
  const args = ["--no-warnings", "--ignore-config", "--no-colors"];
  if (s.jsRuntime) args.push("--js-runtimes", `node:${process.execPath}`);
  const browser = (process.env.YTDLP_COOKIES_BROWSER || "").trim();
  if (/^[a-z]+$/.test(browser)) args.push("--cookies-from-browser", browser);
  return args;
}

/** Turns yt-dlp's stderr into a short, useful message. */
function explain(tail: string, what: string): ProviderError {
  const err = tail.split("\n").filter(l => /ERROR/.test(l)).pop()?.replace(/^.*?ERROR:\s*/, "") ?? tail.trim().split("\n").pop() ?? "";
  if (/confirm you.?re not a bot|sign in to confirm/i.test(err)) {
    return new ProviderError(`YouTube asked to confirm you're not a bot. Add YTDLP_COOKIES_BROWSER=brave (or firefox/chrome, the browser where you're logged in to YouTube) to .env.local and restart, or update yt-dlp. (${what})`, 502);
  }
  if (/Video unavailable|Private video|removed/i.test(err)) return new ProviderError(`That video is unavailable (private or removed). (${what})`, 404);
  if (/Unsupported URL/i.test(err)) return new ProviderError(`yt-dlp can't download from that link. (${what})`, 400);
  if (/HTTP Error 429|Too Many Requests/i.test(err)) return new ProviderError(`YouTube is rate-limiting this computer. Wait a while and try again. (${what})`, 429);
  return new ProviderError(`${what} failed: ${err.slice(0, 400) || "yt-dlp gave no reason"}. If YouTube changed something, updating yt-dlp usually fixes it.`, 502);
}

/* -------------------------------------------------------------------- search */

export const youtubeUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;

/** YouTube search. `ccOnly` uses YouTube's own "Creative Commons" filter. */
export async function searchYoutube(query: string, opts: { limit: number; ccOnly: boolean; signal?: AbortSignal }): Promise<FootageCandidate[]> {
  const q = query.trim().slice(0, 200);
  if (!q) return [];
  const target = opts.ccOnly
    ? `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&sp=EgIwAQ%3D%3D`
    : `ytsearch${opts.limit}:${q}`;
  const args = [...await baseArgs(), "--flat-playlist", "--dump-single-json", "--playlist-end", String(opts.limit), "--", target];
  const r = await run(args, { timeoutMs: 90_000, signal: opts.signal });
  if (r.code !== 0) throw explain(r.stderrTail, `Searching YouTube for “${q}”`);
  let data: { entries?: Record<string, unknown>[] };
  try { data = JSON.parse(r.stdout); } catch { throw new ProviderError("yt-dlp returned something unreadable for the YouTube search.", 502); }
  return (data.entries ?? []).flatMap(e => {
    const id = typeof e.id === "string" ? e.id : "";
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(id) || e.live_status === "is_live") return [];
    const thumbs = Array.isArray(e.thumbnails) ? e.thumbnails as { url?: string; width?: number }[] : [];
    const thumb = thumbs.filter(t => typeof t.url === "string" && t.url.startsWith("https://")).sort((a, b) => (a.width ?? 0) - (b.width ?? 0)).find(t => (t.width ?? 0) >= 300)?.url
      ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    return [{
      id: `yt:${id}`, source: "youtube" as const, url: youtubeUrl(id), title: String(e.title ?? "").slice(0, 300),
      author: String(e.channel ?? e.uploader ?? "").slice(0, 200), duration: typeof e.duration === "number" ? e.duration : 0,
      thumb, views: typeof e.view_count === "number" ? e.view_count : 0,
      license: opts.ccOnly ? "cc" as const : "copyrighted" as const, query: q,
    }];
  });
}

/** Internet Archive search (movies). Free, no key; much of it is public domain. */
export async function searchArchive(query: string, limit: number, signal?: AbortSignal): Promise<FootageCandidate[]> {
  const q = query.trim().slice(0, 200);
  if (!q) return [];
  const params = new URLSearchParams({ q: `(${q}) AND mediatype:(movies)`, rows: String(limit), output: "json", sort: "downloads desc" });
  for (const f of ["identifier", "title", "creator", "licenseurl", "downloads", "runtime"]) params.append("fl[]", f);
  let res: Response;
  try {
    res = await fetch(`https://archive.org/advancedsearch.php?${params}`, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000), headers: { "User-Agent": "WonderboyStudio/1.0" } });
  } catch {
    throwIfAborted(signal);
    throw new ProviderError(`Could not reach archive.org to search for “${q}”.`, 502);
  }
  if (!res.ok) throw new ProviderError(`archive.org answered ${res.status} for “${q}”.`, 502);
  const data = await res.json().catch(() => ({})) as { response?: { docs?: Record<string, unknown>[] } };
  return (data.response?.docs ?? []).flatMap(d => {
    const id = typeof d.identifier === "string" ? d.identifier : "";
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(id)) return [];
    const lic = String(d.licenseurl ?? "");
    const creator = Array.isArray(d.creator) ? d.creator.join(", ") : String(d.creator ?? "");
    return [{
      id: `ia:${id}`, source: "archive" as const, url: `https://archive.org/details/${id}`, title: String(Array.isArray(d.title) ? d.title[0] : d.title ?? id).slice(0, 300),
      author: creator.slice(0, 200), duration: parseRuntime(d.runtime), thumb: `https://archive.org/services/img/${id}`, views: typeof d.downloads === "number" ? d.downloads : 0,
      license: /publicdomain/i.test(lic) ? "public-domain" as const : /creativecommons/i.test(lic) ? "cc" as const : "unknown" as const, query: q,
    }];
  });
}

/** archive.org "runtime": "1:12:30", "72 min", "00:05:10"… → seconds (0 = unknown). */
function parseRuntime(v: unknown): number {
  const s = String(Array.isArray(v) ? v[0] : v ?? "").trim();
  const hms = /^(?:(\d+):)?(\d{1,2}):(\d{2})/.exec(s);
  if (hms) return (Number(hms[1] ?? 0) * 3600) + Number(hms[2]) * 60 + Number(hms[3]);
  const min = /(\d+)\s*min/i.exec(s);
  return min ? Number(min[1]) * 60 : 0;
}

/* ------------------------------------------------------------------ download */

export interface Downloaded {
  filePath: string;
  title: string;
  author: string;
  url: string;
  duration: number;
  license: string; // yt-dlp's license text ("" = standard licence)
}

/**
 * Downloads one video at up to `maxHeight` (prefers MP4/H.264 when that quality exists; 1440p/2160p on
 * YouTube are usually VP9/AV1). Writes into `outDir`; `onProgress` gets 0–1 and a short message.
 */
export async function downloadVideo(url: string, maxHeight: number, outDir: string, onProgress: (fraction: number, message: string) => void, onSpawn: (c: ChildProcess) => void, signal?: AbortSignal): Promise<Downloaded> {
  if (!/^https?:\/\/\S+$/i.test(url)) throw new ProviderError("Only http(s) links can be downloaded.", 400);
  await fs.mkdir(outDir, { recursive: true });
  const marker = "WBDONE ";
  const args = [...await baseArgs(),
    "--no-playlist", "--newline", "--no-part", "--no-mtime", "--max-filesize", "8G",
    "-f", "bv*+ba/b", "-S", `res:${maxHeight},vcodec:h264,ext:mp4:m4a`, "--merge-output-format", "mp4",
    "-o", path.join(outDir, "%(id)s.%(ext)s"),
    "--progress-template", "download:WBPROG %(progress._percent_str)s|%(progress._eta_str)s|%(info.format_id)s",
    "--print", `after_move:${marker}%(.{filepath,title,uploader,channel,webpage_url,duration,license})j`,
    "--", url];
  let result: Record<string, unknown> | null = null;
  let streams = 0, lastFormat = "";
  const r = await run(args, {
    timeoutMs: 4 * 60 * 60_000,
    onSpawn,
    onLine: line => {
      if (line.startsWith(marker)) { try { result = JSON.parse(line.slice(marker.length)); } catch { /* ignore */ } return; }
      const m = /^WBPROG\s+([\d.]+)%\|([^|]*)\|(.*)$/.exec(line.trim());
      if (m) {
        if (m[3] !== lastFormat) { lastFormat = m[3]; streams++; }
        const part = streams > 1 ? "audio" : "video";
        onProgress(Math.min(1, Number(m[1]) / 100), `Downloading ${part}… ${Math.round(Number(m[1]))}%${m[2] && m[2] !== "NA" ? ` · ${m[2].trim()} left` : ""}`);
      } else if (/\[Merger\]|\[VideoConvertor\]|\[FixupM3u8\]/.test(line)) {
        onProgress(1, "Joining video and audio…");
      }
    },
    signal,
  });
  if (r.code !== 0 || !result) throw explain(r.stderrTail, "Downloading");
  const res = result as Record<string, unknown>;
  const filePath = String(res.filepath ?? "");
  if (!filePath || !existsSync(filePath)) throw new ProviderError("yt-dlp finished but the file wasn't found.", 500);
  return {
    filePath, title: String(res.title ?? "").slice(0, 300), author: String(res.channel ?? res.uploader ?? "").slice(0, 200),
    url: String(res.webpage_url ?? url).slice(0, 2000), duration: typeof res.duration === "number" ? res.duration : 0,
    license: typeof res.license === "string" ? res.license : "",
  };
}

/* ------------------------------------------------- Internet Archive (no yt-dlp) */

interface ArchiveFile { name?: string; format?: string; size?: string; height?: string; width?: string; length?: string; source?: string }

const ARCHIVE_VIDEO = /\.(mp4|m4v|webm|mkv|mov)$/i;

/** Picks the best video file of an Internet Archive item: the tallest ≤ maxHeight (else the smallest), longest first. */
function pickArchiveFile(files: ArchiveFile[], maxHeight: number): ArchiveFile | null {
  const videos = files.filter(f => typeof f.name === "string" && ARCHIVE_VIDEO.test(f.name) && !/thumb|sample|preview/i.test(f.name));
  if (!videos.length) return null;
  const h = (f: ArchiveFile) => Number(f.height) || (/512kb/i.test(f.format ?? "") ? 240 : 480); // derivatives without a height are small
  const len = (f: ArchiveFile) => Number(f.length) || 0;
  const longest = Math.max(...videos.map(len));
  // Items can hold several films/reels: keep the main one (the longest), then choose its quality.
  const main = longest ? videos.filter(f => len(f) >= longest * 0.9) : videos;
  const fits = main.filter(f => h(f) <= maxHeight);
  const pool = fits.length ? fits : [...main].sort((a, b) => h(a) - h(b)).slice(0, 1);
  return pool.sort((a, b) => h(b) - h(a) || Number(b.size ?? 0) - Number(a.size ?? 0))[0] ?? null;
}

/** Downloads an Internet Archive film through archive.org's own metadata API (free, no yt-dlp needed). */
export async function downloadArchive(identifier: string, maxHeight: number, outDir: string, onProgress: (fraction: number, message: string) => void, signal: AbortSignal): Promise<Downloaded> {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(identifier)) throw new ProviderError("That isn't an Internet Archive item link.", 400);
  onProgress(0, "Reading the Internet Archive item…");
  let meta: { files?: ArchiveFile[]; metadata?: Record<string, unknown>; is_dark?: boolean };
  try {
    const r = await fetch(`https://archive.org/metadata/${identifier}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
    if (!r.ok) throw new ProviderError(`archive.org answered ${r.status}.`, 502);
    meta = await r.json();
  } catch (e) {
    if (signal.aborted) throw new ProviderError("Cancelled.", 499);
    throw e instanceof ProviderError ? e : new ProviderError("Could not reach archive.org.", 502);
  }
  if (!meta.files?.length || meta.is_dark) throw new ProviderError("That Internet Archive item doesn't exist or isn't available.", 404);
  const file = pickArchiveFile(meta.files, maxHeight);
  if (!file?.name) throw new ProviderError("That Internet Archive item has no video file (it may be audio, images or text).", 404);
  const ext = (ARCHIVE_VIDEO.exec(file.name)?.[1] ?? "mp4").toLowerCase();
  await fs.mkdir(outDir, { recursive: true });
  const dest = path.join(outDir, `${identifier}.${ext}`);
  const url = `https://archive.org/download/${identifier}/${file.name.split("/").map(encodeURIComponent).join("/")}`;
  let res: Response;
  try {
    res = await fetch(url, { signal, redirect: "follow" });
  } catch {
    if (signal.aborted) throw new ProviderError("Cancelled.", 499);
    throw new ProviderError("The download from archive.org failed to start.", 502);
  }
  if (!res.ok || !res.body) throw new ProviderError(`archive.org answered ${res.status} for the video file.`, 502);
  const total = Number(res.headers.get("content-length")) || Number(file.size) || 0;
  if (total > 8 * 1024 ** 3) throw new ProviderError("That film is larger than 8 GB. Choose a lower quality.", 413);
  let got = 0;
  const started = Date.now();
  const out = createWriteStream(dest);
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      got += chunk.length;
      if (!out.write(chunk)) await new Promise<void>(r => out.once("drain", () => r()));
      if (total) {
        const rate = got / Math.max(1, (Date.now() - started) / 1000);
        const left = Math.round((total - got) / Math.max(1, rate));
        onProgress(got / total, `Downloading… ${Math.round((got / total) * 100)}% · ${left >= 60 ? `${Math.floor(left / 60)} min` : `${left} s`} left`);
      }
    }
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())));
  } catch (e) {
    out.destroy();
    await fs.rm(dest, { force: true });
    if (signal.aborted) throw new ProviderError("Cancelled.", 499);
    throw new ProviderError(`The download from archive.org was interrupted (${e instanceof Error ? e.message : "network error"}). Press Retry.`, 502);
  }
  const m = meta.metadata ?? {};
  const first = (v: unknown) => String(Array.isArray(v) ? v[0] ?? "" : v ?? "");
  const lic = first(m.licenseurl);
  return {
    filePath: dest, title: first(m.title).slice(0, 300) || identifier, author: first(m.creator).slice(0, 200), url: `https://archive.org/details/${identifier}`,
    duration: Number(file.length) || 0, license: /publicdomain/i.test(lic) ? "public domain" : /creativecommons/i.test(lic) ? "creative commons" : "",
  };
}

/* ------------------------------------------- storyboards + short sections */

export interface Storyboard {
  /** Sheets in time order; each holds rows × columns thumbnails, one every 1/fps seconds. */
  sheets: string[];
  width: number; // one thumbnail
  height: number;
  rows: number;
  columns: number;
  fps: number;
}

export interface VideoInfo {
  id: string;
  url: string;
  title: string;
  author: string;
  duration: number;
  license: string; // "" = YouTube's standard licence
  storyboard: Storyboard | null;
}

/** Metadata + the storyboard (YouTube's seek-bar thumbnails), so a video can be judged without downloading it. */
export async function videoInfo(url: string, signal?: AbortSignal): Promise<VideoInfo> {
  if (!/^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{6,20}$/.test(url)) throw new ProviderError("Only YouTube video links are supported here.", 400);
  const r = await run([...await baseArgs(), "--no-playlist", "-J", "--", url], { timeoutMs: 120_000, signal });
  if (r.code !== 0) throw explain(r.stderrTail, "Reading the YouTube video");
  let d: Record<string, unknown>;
  try { d = JSON.parse(r.stdout) as Record<string, unknown>; } catch { throw new ProviderError("yt-dlp returned something unreadable for the video.", 502); }
  const formats = Array.isArray(d.formats) ? d.formats as Record<string, unknown>[] : [];
  // The largest storyboard (sb0 = 160×90 thumbnails on most videos).
  const sb = formats
    .filter(f => typeof f.format_id === "string" && /^sb\d+$/.test(f.format_id) && Array.isArray(f.fragments) && Number(f.fps) > 0 && Number(f.rows) > 0 && Number(f.columns) > 0)
    .sort((a, b) => Number(b.width ?? 0) - Number(a.width ?? 0))[0];
  const sheets = sb ? (sb.fragments as { url?: unknown }[]).map(f => String(f.url ?? "")).filter(u => /^https:\/\/i\.ytimg\.com\//.test(u)) : [];
  return {
    id: String(d.id ?? ""), url: String(d.webpage_url ?? url).slice(0, 2000), title: String(d.title ?? "").slice(0, 300),
    author: String(d.channel ?? d.uploader ?? "").slice(0, 200), duration: typeof d.duration === "number" ? d.duration : 0,
    license: typeof d.license === "string" ? d.license : "",
    storyboard: sb && sheets.length ? { sheets, width: Number(sb.width), height: Number(sb.height), rows: Number(sb.rows), columns: Number(sb.columns), fps: Number(sb.fps) } : null,
  };
}

/** Downloads one storyboard sheet (a JPEG from i.ytimg.com). */
export async function downloadSheet(url: string, dest: string, signal?: AbortSignal): Promise<void> {
  if (!/^https:\/\/i\.ytimg\.com\//.test(url)) throw new ProviderError("Unexpected storyboard link.", 502);
  const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) })
    .catch(() => { throwIfAborted(signal); throw new ProviderError("Could not load YouTube's preview thumbnails.", 502); });
  if (!res.ok) throw new ProviderError(`YouTube's preview thumbnails answered ${res.status}.`, 502);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 5_000_000) throw new ProviderError("Storyboard image too large.", 502);
  await fs.writeFile(dest, buf);
}

/**
 * Downloads only `from`–`to` seconds of a video (up to `maxHeight`, H.264/AAC preferred, MP4). Without
 * re-encoding the piece starts at the keyframe before `from`, so it can begin a second or two early.
 */
export async function downloadSection(url: string, from: number, to: number, maxHeight: number, outDir: string, signal?: AbortSignal): Promise<string> {
  if (!/^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{6,20}$/.test(url)) throw new ProviderError("Only YouTube video links are supported here.", 400);
  await fs.mkdir(outDir, { recursive: true });
  const marker = "WBDONE ";
  const h = Math.round(maxHeight);
  const args = [...await baseArgs(),
    "--no-playlist", "--no-part", "--no-mtime",
    "-f", `bv*[height<=${h}][vcodec^=avc1]+ba[ext=m4a]/b[height<=${h}][ext=mp4]/bv*[height<=${h}]+ba/b`, "--merge-output-format", "mp4",
    "--download-sections", `*${Math.max(0, from).toFixed(1)}-${Math.max(from + 1, to).toFixed(1)}`,
    "-o", path.join(outDir, "%(id)s-section.%(ext)s"),
    "--print", `after_move:${marker}%(filepath)j`,
    "--", url];
  let filePath = "";
  const r = await run(args, {
    timeoutMs: 10 * 60_000, signal,
    onLine: line => { if (line.startsWith(marker)) { try { filePath = String(JSON.parse(line.slice(marker.length))); } catch { /* ignore */ } } },
  });
  if (r.code !== 0 || !filePath) throw explain(r.stderrTail, "Downloading the clip");
  if (!existsSync(filePath)) throw new ProviderError("yt-dlp finished but the clip wasn't found.", 500);
  return filePath;
}
