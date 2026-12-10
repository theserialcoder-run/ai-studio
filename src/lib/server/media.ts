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

/**
 * A 1920×1080 PNG title for a Kdenlive overlay track: the whole frame dimmed (black at `dim` opacity) with big
 * lettering centred on it (fill colour, a dark outline and a soft drop shadow). Drawn by ffmpeg's drawtext, which
 * draws the outline under the letters (Kdenlive's SVG renderer ignores paint-order and painted it over them).
 */
export async function titleImage(text: string, output: string, opts: { fontFile: string; fontSize?: number; color?: string; dim?: number }, signal?: AbortSignal): Promise<void> {
  await requireTools();
  const textFile = `${output}.txt`;
  await fs.writeFile(textFile, text);
  const esc = (p: string) => p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
  const size = opts.fontSize ?? 190;
  // The see-through black is the background itself (drawbox onto transparent pixels left them transparent).
  const dim = Math.max(0, Math.min(0.9, opts.dim ?? 0.45));
  const filter = [
    `drawtext=fontfile='${esc(opts.fontFile)}':textfile='${esc(textFile)}':fontsize=${size}:fontcolor=${opts.color ?? "0xFFD84D"}`
      + `:borderw=${Math.round(size / 16)}:bordercolor=0x15110C:shadowx=${Math.round(size / 25)}:shadowy=${Math.round(size / 20)}:shadowcolor=black@0.55`
      + `:line_spacing=${Math.round(size / 8)}:text_align=C:x=(w-text_w)/2:y=(h-text_h)/2`,
  ].join(",");
  try {
    const r = await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=black@${dim}:s=1920x1080,format=rgba`,
      "-vf", filter, "-frames:v", "1", output], { timeoutMs: 60_000, signal });
    if (r.code !== 0) throw ffError("Drawing a title", r.stderrTail);
  } finally {
    await fs.rm(textFile, { force: true });
  }
}
