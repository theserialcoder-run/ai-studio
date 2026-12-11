// ffmpeg / ffprobe helpers for Story Cuts. Server-only.
// Processes are spawned directly (never through a shell), so file paths can't inject commands.
// Install once: `sudo apt install ffmpeg` (or set FFMPEG_PATH / FFPROBE_PATH).
import { spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { ProviderError, throwIfAborted } from "./ai/http";

const ffmpegBin = () => (process.env.FFMPEG_PATH || "").trim() || "ffmpeg";
const ffprobeBin = () => (process.env.FFPROBE_PATH || "").trim() || "ffprobe";

interface RunOptions {
  onStderrLine?: (line: string) => void;
  onStdoutLine?: (line: string) => void;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function run(bin: string, args: string[], opts: RunOptions = {}): Promise<{ code: number; stdout: string; stderrTail: string }> {
  return new Promise((resolve, reject) => {
    try { throwIfAborted(opts.signal); } catch (e) { reject(e); return; }
    let child;
    try {
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      reject(e);
      return;
    }
    let stdout = "", stderrTail = "", outBuf = "", errBuf = "";
    const timer = opts.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs) : null;
    let abortTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (abortTimer) clearTimeout(abortTimer);
      opts.signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      child.kill("SIGTERM");
      abortTimer = setTimeout(() => child.kill("SIGKILL"), 3000);
    };
    opts.signal?.addEventListener("abort", abort, { once: true });
    if (opts.signal?.aborted) abort();
    child.stdout.on("data", (d: Buffer) => {
      const s = d.toString();
      if (stdout.length < 2_000_000) stdout += s;
      if (opts.onStdoutLine) {
        outBuf += s;
        const lines = outBuf.split("\n");
        outBuf = lines.pop() ?? "";
        lines.forEach(opts.onStdoutLine);
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      const s = d.toString();
      stderrTail = (stderrTail + s).slice(-4000);
      if (opts.onStderrLine) {
        errBuf += s;
        const lines = errBuf.split("\n");
        errBuf = lines.pop() ?? "";
        lines.forEach(opts.onStderrLine);
      }
    });
    child.on("error", e => { cleanup(); reject(opts.signal?.aborted ? new ProviderError("Cancelled.", 499) : e); });
    child.on("close", code => {
      cleanup();
      if (errBuf && opts.onStderrLine) opts.onStderrLine(errBuf);
      if (opts.signal?.aborted) reject(new ProviderError("Cancelled.", 499));
      else resolve({ code: code ?? -1, stdout, stderrTail });
    });
  });
}

let toolsOk: boolean | null = null;

/** Whether ffmpeg and ffprobe are installed. Success is cached; failure is re-checked each time. */
export async function mediaTools(): Promise<{ ok: boolean; error?: string }> {
  if (toolsOk) return { ok: true };
  try {
    const a = await run(ffmpegBin(), ["-hide_banner", "-version"], { timeoutMs: 10_000 });
    const b = await run(ffprobeBin(), ["-hide_banner", "-version"], { timeoutMs: 10_000 });
    toolsOk = a.code === 0 && b.code === 0;
  } catch {
    toolsOk = false;
  }
  return toolsOk ? { ok: true } : { ok: false, error: "ffmpeg is not installed. Install it once with: sudo apt install ffmpeg (then restart Wonderboy). Or set FFMPEG_PATH and FFPROBE_PATH." };
}

async function requireTools() {
  const t = await mediaTools();
  if (!t.ok) throw new ProviderError(t.error!, 400);
}

function ffError(what: string, tail: string): ProviderError {
  const last = tail.trim().split("\n").filter(l => l.trim()).slice(-3).join(" | ");
  return new ProviderError(`${what} failed. ffmpeg said: ${last.slice(0, 500) || "no output"}`, 500);
}

export interface Probe { duration: number; hasAudio: boolean; width: number; height: number }

export async function probe(file: string, signal?: AbortSignal): Promise<Probe> {
  await requireTools();
  const r = await run(ffprobeBin(), ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], { timeoutMs: 60_000, signal });
  if (r.code !== 0) throw ffError("Reading the video", r.stderrTail);
  const j = JSON.parse(r.stdout) as { format?: { duration?: string }; streams?: { codec_type?: string; width?: number; height?: number; duration?: string }[] };
  const video = j.streams?.find(s => s.codec_type === "video");
  if (!video) throw new ProviderError("This file has no video stream.", 400);
  const duration = Number(j.format?.duration ?? video.duration ?? 0);
  if (!(duration > 0)) throw new ProviderError("Could not read the video's duration.", 400);
  return { duration, hasAudio: !!j.streams?.some(s => s.codec_type === "audio"), width: video.width ?? 0, height: video.height ?? 0 };
}

export async function probeAudioDuration(file: string, signal?: AbortSignal): Promise<number> {
  await requireTools();
  const r = await run(ffprobeBin(), ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], { timeoutMs: 60_000, signal });
  if (r.code !== 0) throw ffError("Reading the audio file", r.stderrTail);
  const j = JSON.parse(r.stdout) as { format?: { duration?: string }; streams?: { codec_type?: string; duration?: string }[] };
  if (!j.streams?.some(s => s.codec_type === "audio")) throw new ProviderError("This file has no audio stream.", 400);
  const duration = Number(j.format?.duration ?? j.streams.find(s => s.codec_type === "audio")?.duration ?? 0);
  if (!(duration > 0) || !isFinite(duration)) throw new ProviderError("Could not read the audio file's duration.", 400);
  return duration;
}

export async function extractAudioSamples(file: string, start: number, duration: number, signal?: AbortSignal): Promise<Float32Array> {
  await requireTools();
  if (!isFinite(start) || start < 0 || !isFinite(duration) || duration <= 0 || duration > 10) {
    throw new ProviderError("Invalid audio sample range.", 400);
  }
  return new Promise((resolve, reject) => {
    try { throwIfAborted(signal); } catch (e) { reject(e); return; }
    let child;
    try {
      child = spawn(ffmpegBin(), [
        "-hide_banner", "-loglevel", "error", "-nostdin", "-ss", String(start), "-i", file, "-t", String(duration),
        "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1",
      ], { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      reject(e);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0, stderrTail = "", timedOut = false, tooLarge = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 60_000);
    let abortTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      clearTimeout(timer);
      if (abortTimer) clearTimeout(abortTimer);
      signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      child.kill("SIGTERM");
      abortTimer = setTimeout(() => child.kill("SIGKILL"), 3000);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2_500_000) {
        tooLarge = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => { stderrTail = (stderrTail + chunk.toString()).slice(-4000); });
    child.on("error", error => { cleanup(); reject(signal?.aborted ? new ProviderError("Cancelled.", 499) : error); });
    child.on("close", code => {
      cleanup();
      if (signal?.aborted) { reject(new ProviderError("Cancelled.", 499)); return; }
      if (timedOut) { reject(new ProviderError("Extracting an audio sample took too long.", 504)); return; }
      if (tooLarge) { reject(new ProviderError("The audio sample exceeded the supported size.", 413)); return; }
      if (code !== 0) { reject(ffError("Extracting an audio sample", stderrTail)); return; }
      const pcm = Buffer.concat(chunks, size);
      if (!pcm.length || pcm.length % 4 !== 0) { reject(new ProviderError("Could not decode an audio sample.", 400)); return; }
      const samples = new Float32Array(pcm.length / 4);
      for (let i = 0; i < samples.length; i++) samples[i] = pcm.readFloatLE(i * 4);
      resolve(samples);
    });
  });
}

const MIN_SCENE = 1.5;
const MAX_SCENE = 12;

/**
 * Finds hard cuts between `start` and `end` and returns scene ranges (seconds in the source).
 * Short scenes are merged into their neighbour; long ones are split evenly.
 */
export async function detectScenes(file: string, start: number, end: number, threshold: number, onProgress: (fraction: number) => void, signal?: AbortSignal): Promise<{ start: number; end: number }[]> {
  await requireTools();
  throwIfAborted(signal);
  const span = end - start;
  const cuts: number[] = [];
  const args = ["-hide_banner", "-nostats", "-ss", String(start), "-t", String(span), "-i", file, "-an", "-sn",
    "-vf", `scale=320:-2,select='gt(scene,${threshold})',showinfo`, "-f", "null", "-", "-progress", "pipe:1"];
  const r = await run(ffmpegBin(), args, {
    onStderrLine: line => {
      if (!line.includes("showinfo")) return;
      const m = /pts_time:\s*([\d.]+)/.exec(line);
      if (m) cuts.push(start + Number(m[1]));
    },
    onStdoutLine: line => {
      const m = /^out_time_us=(\d+)/.exec(line) ?? /^out_time_ms=(\d+)/.exec(line);
      if (m) onProgress(Math.min(1, Number(m[1]) / 1e6 / span));
    },
    timeoutMs: 3 * 60 * 60_000,
    signal,
  });
  if (r.code !== 0) throw ffError("Scene detection", r.stderrTail);

  const bounds = [start, ...cuts.filter(c => c > start + 0.2 && c < end - 0.2).sort((a, b) => a - b), end];
  let scenes = bounds.slice(0, -1).map((s, i) => ({ start: s, end: bounds[i + 1] }));
  // Merge scenes shorter than MIN_SCENE into the previous one (or the next, for the first).
  const merged: { start: number; end: number }[] = [];
  for (const s of scenes) {
    const prev = merged[merged.length - 1];
    if (prev && (s.end - s.start < MIN_SCENE || prev.end - prev.start < MIN_SCENE)) prev.end = s.end;
    else merged.push({ ...s });
  }
  scenes = merged;
  // Split long scenes into even parts of at most MAX_SCENE.
  const out: { start: number; end: number }[] = [];
  for (const s of scenes) {
    const parts = Math.max(1, Math.ceil((s.end - s.start) / MAX_SCENE));
    const len = (s.end - s.start) / parts;
    for (let i = 0; i < parts; i++) out.push({ start: round(s.start + i * len), end: round(i === parts - 1 ? s.end : s.start + (i + 1) * len) });
  }
  return out;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** One small JPEG frame at `time` seconds. */
export async function extractFrame(file: string, time: number, outPath: string, signal?: AbortSignal): Promise<void> {
  await requireTools();
  throwIfAborted(signal);
  const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(Math.max(0, time)), "-i", file,
    "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "5", outPath], { timeoutMs: 120_000, signal });
  if (r.code !== 0) throw ffError("Extracting a frame", r.stderrTail);
}

/** A full-resolution last frame, used to hold a Kdenlive clip when its source ends before its slot. */
export async function extractFreezeFrame(file: string, time: number, outPath: string, signal?: AbortSignal): Promise<void> {
  await requireTools();
  throwIfAborted(signal);
  const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(Math.max(0, time)), "-i", file,
    "-frames:v", "1", "-q:v", "2", outPath], { timeoutMs: 120_000, signal });
  if (r.code !== 0) throw ffError("Extracting a freeze frame", r.stderrTail);
}

/**
 * Up to `count` small frames spread evenly over [start, start + length], in one ffmpeg run.
 * Returns the frames that were written, with their time from `start`.
 */
export async function extractFramesEvery(file: string, start: number, length: number, count: number, outDir: string, prefix: string, signal?: AbortSignal): Promise<{ path: string; time: number }[]> {
  await requireTools();
  throwIfAborted(signal);
  const step = length / count;
  const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(round(Math.max(0, start + step / 2))), "-t", String(round(length)), "-i", file,
    "-vf", `fps=${(1 / step).toFixed(4)},scale=320:-2`, "-frames:v", String(count), "-q:v", "6", path.join(outDir, `${prefix}-%02d.jpg`)], { timeoutMs: 120_000, signal });
  if (r.code !== 0) throw ffError("Extracting frames", r.stderrTail);
  const out: { path: string; time: number }[] = [];
  for (let i = 0; i < count; i++) {
    const p = path.join(outDir, `${prefix}-${String(i + 1).padStart(2, "0")}.jpg`);
    if (existsSync(p)) out.push({ path: p, time: Math.round((i * step + step / 2) * 10) / 10 });
  }
  return out;
}

export interface RenderPart {
  file: string; // source video
  start: number;
  duration: number; // output length of this part
  hasAudio: boolean;
  voiceFile: string | null; // WAV
  still?: boolean; // a photo: shown with a slow zoom for `duration`
}

const W = 1920, H = 1080, FPS = 30, VOICE_DELAY_MS = 150;

/** Renders each part to 1080p30 H.264/AAC, then joins them losslessly into `outPath`. */
export async function renderParts(parts: RenderPart[], filmVolume: number, workDir: string, outPath: string, onProgress: (fraction: number, message: string) => void, signal?: AbortSignal): Promise<void> {
  await requireTools();
  throwIfAborted(signal);
  await fs.mkdir(workDir, { recursive: true });
  const total = parts.reduce((s, p) => s + p.duration, 0) || 1;
  let done = 0;
  const partFiles: string[] = [];

  for (let i = 0; i < parts.length; i++) {
    throwIfAborted(signal);
    const p = parts[i];
    const partFile = path.join(workDir, `part-${String(i).padStart(4, "0")}.mp4`);
    const args = p.still
      ? ["-hide_banner", "-nostats", "-y", "-loop", "1", "-framerate", String(FPS), "-t", p.duration.toFixed(3), "-i", p.file]
      : ["-hide_banner", "-nostats", "-y", "-ss", String(p.start), "-i", p.file];
    let idx = 1;
    let voiceIdx = -1, silentIdx = -1;
    if (p.voiceFile) { args.push("-i", p.voiceFile); voiceIdx = idx++; }
    if (!p.hasAudio) { args.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"); silentIdx = idx++; }
    const vol = Math.max(0, Math.min(1, filmVolume));
    const film = p.hasAudio ? `[0:a]aresample=48000,aformat=channel_layouts=stereo,volume=${vol},apad[fa]` : `[${silentIdx}:a]anull[fa]`;
    const frames = Math.max(1, Math.round(p.duration * FPS));
    const video = p.still
      // Photos fill the frame and zoom in slowly (about 8% over the clip).
      ? `[0:v]scale=${W * 1.25}:${H * 1.25}:force_original_aspect_ratio=increase,crop=${W * 1.25}:${H * 1.25},zoompan=z='1+0.08*on/${frames}':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${W}x${H}:fps=${FPS},setsar=1,format=yuv420p[v]`
      : `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${FPS},format=yuv420p,tpad=stop_mode=clone:stop_duration=${p.duration.toFixed(3)}[v]`;
    const filters = [video, film];
    if (voiceIdx >= 0) {
      filters.push(`[${voiceIdx}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${VOICE_DELAY_MS}|${VOICE_DELAY_MS},apad[va]`);
      filters.push(`[fa][va]amix=inputs=2:duration=first:normalize=0[a]`);
    } else {
      filters.push(`[fa]anull[a]`);
    }
    args.push("-filter_complex", filters.join(";"), "-map", "[v]", "-map", "[a]", "-t", p.duration.toFixed(3),
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
      "-progress", "pipe:1", partFile);
    const base = done;
    const r = await run(ffmpegBin(), args, {
      onStdoutLine: line => {
        const m = /^out_time_us=(\d+)/.exec(line) ?? /^out_time_ms=(\d+)/.exec(line);
        if (m) onProgress(Math.min(1, (base + Math.min(p.duration, Number(m[1]) / 1e6)) / total), `Rendering part ${i + 1} of ${parts.length}…`);
      },
      timeoutMs: 60 * 60_000,
      signal,
    });
    if (r.code !== 0) throw ffError(`Rendering part ${i + 1}`, r.stderrTail);
    partFiles.push(partFile);
    done += p.duration;
    onProgress(done / total, `Rendered part ${i + 1} of ${parts.length}`);
  }

  onProgress(1, "Joining parts…");
  throwIfAborted(signal);
  const list = path.join(workDir, "parts.txt");
  await fs.writeFile(list, partFiles.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"));
  const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", outPath], { timeoutMs: 30 * 60_000, signal });
  if (r.code !== 0) throw ffError("Joining the parts", r.stderrTail);
}

/** Decodes any audio (or a video's sound) to a mono 16-bit WAV at `sampleRate`: the creator's own voiceover. */
export async function decodeToWav(input: string, output: string, sampleRate: number, signal?: AbortSignal): Promise<void> {
  await requireTools();
  const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-i", input,
    "-vn", "-ac", "1", "-ar", String(sampleRate), "-c:a", "pcm_s16le", "-f", "wav", output], { timeoutMs: 10 * 60_000, signal });
  if (r.code !== 0) throw ffError("Reading the voiceover", r.stderrTail);
}

/** Writes `input` (any image) as a JPEG that fills `width`×`height` (scaled up or down, centre-cropped). */
export async function fitImage(input: string, output: string, width: number, height: number, signal?: AbortSignal): Promise<void> {
  await requireTools();
  const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-i", input,
    "-vf", `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${width}:${height},setsar=1`,
    "-frames:v", "1", "-q:v", "2", output], { timeoutMs: 60_000, signal });
  if (r.code !== 0) throw ffError("Preparing the image", r.stderrTail);
}

/** A plain 1920×1080 screen in one colour (the dark "beat" screen between lines). */
export async function blankImage(output: string, color: string, signal?: AbortSignal): Promise<void> {
  await requireTools();
  const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=1920x1080`,
    "-frames:v", "1", output], { timeoutMs: 60_000, signal });
  if (r.code !== 0) throw ffError("Making the blank screen", r.stderrTail);
}

/** Writes `input` as a JPEG no larger than `maxSide` on its longest side (aspect kept): reference images for image models. */
export async function shrinkImage(input: string, output: string, maxSide: number, signal?: AbortSignal): Promise<void> {
  await requireTools();
  const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-i", input,
    "-vf", `scale='min(${maxSide},iw)':'min(${maxSide},ih)':force_original_aspect_ratio=decrease:flags=lanczos,setsar=1`,
    "-frames:v", "1", "-q:v", "3", output], { timeoutMs: 60_000, signal });
  if (r.code !== 0) throw ffError("Preparing a reference image", r.stderrTail);
}

/** Cuts a w×h rectangle at x,y out of an image (e.g. one thumbnail of a YouTube storyboard sheet) into a JPEG. */
export async function cropImage(input: string, x: number, y: number, w: number, h: number, output: string, signal?: AbortSignal): Promise<void> {
  await requireTools();
  const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-i", input,
    "-vf", `crop=${Math.round(w)}:${Math.round(h)}:${Math.round(x)}:${Math.round(y)}`, "-frames:v", "1", "-q:v", "3", output], { timeoutMs: 30_000, signal });
  if (r.code !== 0) throw ffError("Cutting a thumbnail", r.stderrTail);
}

export type CaptionStyle = "glow" | "neon";

/**
 * A 1920×1080 transparent PNG caption for a Kdenlive overlay track, centred at `centerY` (default 760: about 70% down,
 * above YouTube's own captions). "glow": cream letters, a thin ink edge and a soft orange glow on a soft dark plate (so
 * they read on bright footage); "neon": white letters
 * glowing orange on a dark plate with a pink neon frame. Drawn by ffmpeg only: each glow is the text drawn on a
 * transparent canvas of its own colour (so blurring only spreads alpha, no dark fringe), blurred and boosted.
 * The font size shrinks for long text so a caption never runs off the frame.
 * Words wrapped in *stars* are emphasised: hot amber letters with a stronger glow, in the same line (one-line captions).
 */
export async function captionImage(text: string, output: string, opts: { fontFile: string; style?: CaptionStyle; centerY?: number }, signal?: AbortSignal): Promise<void> {
  await requireTools();
  // *word* marks emphasis; the stars are never drawn.
  const marked = /\*[^*\n]+\*/.test(text) && !text.includes("\n");
  const spans: [number, number][] = [];
  let plain = "";
  for (const [i, part] of text.split("*").entries()) {
    if (marked && i % 2 === 1) spans.push([plain.length, plain.length + part.length]);
    plain += part;
  }
  if (!marked) plain = text.replace(/\*/g, "");
  const textFile = `${output}.txt`;
  await fs.writeFile(textFile, plain);
  const esc = (p: string) => p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
  const style = opts.style ?? "glow";
  const longest = Math.max(1, ...plain.split("\n").map(l => [...l].length));
  const room = style === "neon" ? 1560 : 1700;
  const size = Math.max(48, Math.min(style === "neon" ? 104 : 118, Math.floor(room / (0.6 * longest))));
  const cy = Math.round(opts.centerY ?? 760);
  const k = (n: number) => Math.max(1, Math.round(n * size / 118));
  // With emphasis the line is placed by its measured ink (centred), so each word's place is known.
  let xExpr = "(w-text_w)/2";
  const regions: { x1: number; x2: number }[] = [];
  if (spans.length) {
    const measure = async (value: string) => {
      const file = `${output}.m.txt`;
      await fs.writeFile(file, value);
      try { return await inkSpan(`fontfile='${esc(opts.fontFile)}':textfile='${esc(file)}':fontsize=${size}`, signal); } finally { await fs.rm(file, { force: true }); }
    };
    const full = await measure(plain);
    const shift = Math.round(960 - (full.x1 + full.x2) / 2); // measured x + shift = final x
    xExpr = String(INK_X + shift);
    const half = 0.13 * size; // about half a space
    for (const [a, b] of spans) {
      const word = plain.slice(a, b).trim();
      const end = (await measure(plain.slice(0, b).trimEnd())).x2;
      const own = await measure(word);
      const start = end - (own.x2 - own.x1);
      const before = plain.slice(0, a).trim() ? (await measure(plain.slice(0, a).trimEnd())).x2 : null;
      regions.push({ x1: Math.round((before === null ? 0 : (before + start) / 2) + shift), x2: Math.round((plain.slice(b).trim() ? end + half : 1920 + INK_X) + shift) });
    }
  }
  const d = `fontfile='${esc(opts.fontFile)}':textfile='${esc(textFile)}':fontsize=${size}:text_align=C:x=${xExpr}:y=${cy}-text_h/2`;
  // Emphasis: a stronger red-orange glow faded in and out at the word's edges (under the letters), then gold letters
  // cut to the word (over the cream ones; the dark edge stays because the gold letters are the same shape).
  const r = regions.map(g => ({ x1: Math.max(0, g.x1), x2: Math.min(1920, g.x2) }));
  const emphasisGlow = (input: string, under: string, out: string): string[] => {
    if (!r.length) return [];
    const feather = k(40);
    const window = r.map(g => `clip(min(X-${g.x1}\\,${g.x2}-X)/${feather}\\,0\\,1)`).join("+");
    return [
      `${input}drawtext=${d}:fontcolor=0xFF4A12:borderw=${k(12)}:bordercolor=0xFF4A12,gblur=sigma=${k(22)},geq=r='r(X\\,Y)':g='g(X\\,Y)':b='b(X\\,Y)':a='min(255\\,alpha(X\\,Y)*2.8*min(1\\,${window}))'[egw]`,
      `${under}[egw]overlay=format=auto${out}`,
    ];
  };
  const emphasisLetters = (input: string, base: string): string[] => {
    if (!r.length) return [];
    return [
      `${input}drawtext=${d}:fontcolor=0xFFD25E:borderw=${k(3)}:bordercolor=0xFFD25E,split=${r.length}${r.map((_, i) => `[ec${i}]`).join("")}`,
      ...r.map((g, i) => `[ec${i}]crop=${Math.max(1, g.x2 - g.x1)}:1080:${g.x1}:0[ecut${i}]`),
      `${base}null[em0]`,
      ...r.map((g, i) => `[em${i}][ecut${i}]overlay=x=${g.x1}:y=0:format=auto[em${i + 1}]`),
    ];
  };
  const emphasisOut = r.length ? `[em${r.length}]` : "";
  const graph = style === "glow"
    ? [
      `[0]split=${r.length ? 6 : 4}[a][b][c][p]${r.length ? "[x][y]" : ""}`,
      // a soft dark plate behind the words, so they read on bright footage too
      `[p]drawtext=${d}:fontcolor=0x000000@0:box=1:boxcolor=0x0A0910@0.55:boxborderw=${k(34)}|${k(46)},gblur=sigma=${k(14)}[pl]`,
      `[a]drawtext=${d}:fontcolor=0xFF7A2F:borderw=${k(10)}:bordercolor=0xFF7A2F,gblur=sigma=${k(26)},lutrgb=a='min(255\\,val*2.4)'[g1]`,
      `[b]drawtext=${d}:fontcolor=0xFF9A50:borderw=${k(4)}:bordercolor=0xFF9A50,gblur=sigma=${k(8)},lutrgb=a='min(255\\,val*2)'[g2]`,
      // ink edge first, then the cream letters (a thin same-colour border thickens the variable font's default Light weight)
      `[c]drawtext=${d}:fontcolor=0x1B1B2F:borderw=${k(8)}:bordercolor=0x1B1B2F,drawtext=${d}:fontcolor=0xFFF1DC:borderw=${k(3)}:bordercolor=0xFFF1DC[t]`,
      "[pl][g1]overlay=format=auto[pg]", `[pg][g2]overlay=format=auto${r.length ? "[g0]" : "[g]"}`,
      ...emphasisGlow("[x]", "[g0]", "[g]"),
      `[g][t]overlay=format=auto${r.length ? "[base]" : ""}`,
      ...emphasisLetters("[y]", "[base]"),
    ]
    : [
      `[0]split=${r.length ? 6 : 4}[a][b][c][e]${r.length ? "[x][y]" : ""}`,
      `[a]drawtext=${d}:fontcolor=0xFF4678@0:box=1:boxcolor=0xFF7896:boxborderw=${k(56)}|${k(64)},split[r1][r2]`,
      `[r1]gblur=sigma=${k(26)},lutrgb=r=255:g=70:b=120:a='min(255\\,val*1.6)'[rg]`,
      `[b]drawtext=${d}:fontcolor=0x000000@0:box=1:boxcolor=0x0E070C@0.88:boxborderw=${k(49)}|${k(57)}[plate]`,
      `[c]drawtext=${d}:fontcolor=0xFF7A2F:borderw=${k(6)}:bordercolor=0xFF7A2F,gblur=sigma=${k(16)},lutrgb=a='min(255\\,val*2.2)'[tg]`,
      `[e]drawtext=${d}:fontcolor=0xFFF8F0:borderw=${k(2)}:bordercolor=0xFFF8F0[t]`,
      "[rg][r2]overlay=format=auto[x1]", "[x1][plate]overlay=format=auto[x2]", `[x2][tg]overlay=format=auto${r.length ? "[x3a]" : "[x3]"}`,
      ...emphasisGlow("[x]", "[x3a]", "[x3]"),
      `[x3][t]overlay=format=auto${r.length ? "[base]" : ""}`,
      ...emphasisLetters("[y]", "[base]"),
    ];
  try {
    const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=0xFF7A2F@0:s=1920x1080,format=rgba`,
      "-filter_complex", graph.join(";"), ...(emphasisOut ? ["-map", emphasisOut] : []), "-frames:v", "1", output], { timeoutMs: 60_000, signal });
    if (r.code !== 0) throw ffError("Drawing a caption", r.stderrTail);
  } finally {
    await fs.rm(textFile, { force: true });
  }
}

const INK_X = 100;

/** Where drawn text puts ink, left to right (x1–x2), when drawn at x = INK_X: ffmpeg's bbox filter on white-on-black. */
async function inkSpan(font: string, signal?: AbortSignal): Promise<{ x1: number; x2: number }> {
  const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "info", "-f", "lavfi", "-i", "color=c=black:s=3840x400",
    "-vf", `drawtext=${font}:fontcolor=white:x=${INK_X}:y=100,bbox=min_val=60`, "-frames:v", "1", "-f", "null", "-"], { timeoutMs: 30_000, signal });
  const m = [...r.stderrTail.matchAll(/x1:(\d+) x2:(\d+)/g)].at(-1);
  if (r.code !== 0 || !m) throw ffError("Measuring a caption", r.stderrTail);
  return { x1: Number(m[1]), x2: Number(m[2]) };
}

const leadCache = new Map<string, number>();

/**
 * Seconds of silence (below -40 dBFS) at the start of an audio file, at most 1.5 s; 0 when it starts with sound.
 * Downloaded sound effects often begin with 0.1-0.7 s of nothing (a crow caw 0.71 s, an error buzzer 0.61 s), which
 * made a sound placed exactly on its word be heard late. Cached per path + size + mtime for this process.
 */
export async function leadingSilence(file: string, signal?: AbortSignal): Promise<number> {
  await requireTools();
  const st = await fs.stat(file);
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (leadCache.has(key)) return leadCache.get(key)!;
  const r = await run(ffmpegBin(), ["-hide_banner", "-nostats", "-loglevel", "info", "-t", "3", "-i", file, "-map", "0:a:0", "-af", "silencedetect=n=-40dB:d=0.03", "-f", "null", "-"], { timeoutMs: 60_000, signal });
  const start = /silence_start: (-?[\d.]+)/.exec(r.stderrTail);
  const end = /silence_end: ([\d.]+)/.exec(r.stderrTail);
  const value = r.code === 0 && start && Number(start[1]) <= 0.01 ? Math.min(1.5, end ? Number(end[1]) : 0) : 0;
  leadCache.set(key, value);
  return value;
}

const loudnessCache = new Map<string, number>();

/** Integrated loudness (LUFS, EBU R128) of a whole file; cached per path + size + mtime for this process. */
export async function integratedLoudness(file: string, signal?: AbortSignal): Promise<number | null> {
  await requireTools();
  const st = await fs.stat(file);
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (loudnessCache.has(key)) return loudnessCache.get(key)!;
  const r = await run(ffmpegBin(), ["-hide_banner", "-nostats", "-i", file, "-map", "0:a:0", "-af", "ebur128", "-f", "null", "-"], { timeoutMs: 120_000, signal });
  const m = [...r.stderrTail.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].at(-1);
  const value = r.code === 0 && m ? Number(m[1]) : NaN;
  if (!isFinite(value) || value < -70) return null;
  loudnessCache.set(key, value);
  return value;
}
