// The creator's own recorded voiceover: one file for the whole script, matched to the script lines by its words
// (Whisper on the CPU hears each word's time; each line is cut in the quietest moment between its last word and the
// next line's first), or, if that can't run, by its pauses and each line's word count. Then cut into one piece per
// line for the render and the Kdenlive export.
// Nothing is saved here: the split returns time ranges and the client stores them on the lines. Server-only.
import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import type { ID, Project } from "../types";
import { countWords } from "../storyCut";
import { encodeWav, parseWav, silenceBounds, trimWavSilence, type Pcm } from "./ai/audio";
import { ProviderError } from "./ai/http";
import { decodeToWav } from "./media";
import { findFile, projectCacheDir, readProject, StorageError } from "./storage";
import { heardWords, type HeardWord } from "./transcribe";

const RATE = 24000; // same as Kokoro, so own and generated lines mix the same way
const FRAME = 0.02; // seconds per loudness frame

export interface VoiceRange { start: number; end: number }

/** The voiceover decoded once to mono WAV (cached per asset in the project's voice cache). */
async function decoded(projectId: string, assetId: ID, signal?: AbortSignal): Promise<Pcm> {
  const f = await findFile(projectId, assetId);
  if (!f) throw new StorageError("The voiceover file is missing from the project. Upload it again.", 400);
  const dir = path.join(projectCacheDir(projectId), "voice");
  await fs.mkdir(dir, { recursive: true });
  const out = path.join(dir, `own-${assetId}.wav`);
  if (!existsSync(out)) {
    const tmp = `${out}.${process.pid}.tmp`;
    try {
      await decodeToWav(f.filePath, tmp, RATE, signal);
      await fs.rename(tmp, out);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }
  return parseWav(await fs.readFile(out));
}

/** Loudness (dBFS) of every 20 ms frame. */
function frameDb(pcm: Pcm): Float64Array {
  const per = Math.round(pcm.sampleRate * FRAME);
  const samples = Math.floor(pcm.data.length / 2);
  const n = Math.floor(samples / per);
  const out = new Float64Array(n);
  for (let f = 0; f < n; f++) {
    let sum = 0;
    for (let i = f * per; i < (f + 1) * per; i++) { const v = pcm.data.readInt16LE(i * 2) / 32768; sum += v * v; }
    out[f] = 10 * Math.log10(sum / per + 1e-12);
  }
  return out;
}

function percentile(values: Float64Array, p: number): number {
  const s = Array.from(values).sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * s.length)))] ?? -90;
}

interface Pause { mid: number; length: number }

/** Pauses between speechStart and speechEnd at least `minLength` long. */
function findPauses(db: Float64Array, threshold: number, minLength: number): { pauses: Pause[]; speechStart: number; speechEnd: number } {
  const loud = Array.from(db, v => v > threshold);
  const first = loud.indexOf(true), last = loud.lastIndexOf(true);
  if (first < 0) return { pauses: [], speechStart: 0, speechEnd: 0 };
  const pauses: Pause[] = [];
  let runStart = -1;
  for (let f = first; f <= last; f++) {
    if (!loud[f]) { if (runStart < 0) runStart = f; continue; }
    if (runStart >= 0) {
      const length = (f - runStart) * FRAME;
      if (length >= minLength) pauses.push({ mid: ((runStart + f) / 2) * FRAME, length });
      runStart = -1;
    }
  }
  return { pauses, speechStart: first * FRAME, speechEnd: (last + 1) * FRAME };
}

/**
 * Picks one pause per line boundary (in order). Each line should last about its share of the words, sit near
 * where the words put it, and longer pauses are likelier boundaries. Exact dynamic programming over the pauses.
 */
function chooseCuts(words: number[], pauses: Pause[], speechStart: number, speechEnd: number): number[] {
  const n = words.length, m = pauses.length;
  const total = words.reduce((a, b) => a + b, 0) || 1;
  const span = speechEnd - speechStart;
  const expected = words.map(w => (w / total) * span); // seconds per line
  const cumulative: number[] = [];
  words.reduce((acc, w, k) => { cumulative[k] = acc + w; return acc + w; }, 0);
  const at = (k: number) => speechStart + (cumulative[k] / total) * span; // where boundary k (after line k) should be
  const posSigma = 2 + 0.06 * span;
  const durCost = (k: number, seconds: number) => ((seconds - expected[k]) / (0.35 * expected[k] + 0.6)) ** 2;
  const bonus = (p: Pause) => -1.5 * Math.log(Math.min(p.length, 1.5) / 0.15);
  const cost = (k: number, j: number) => ((pauses[j].mid - at(k)) / posSigma) ** 2 + bonus(pauses[j]);

  // best[k][j]: lowest cost with boundary k (0-based, after line k) at pause j.
  const best: Float64Array[] = [], from: Int32Array[] = [];
  for (let k = 0; k < n - 1; k++) {
    best.push(new Float64Array(m).fill(Infinity));
    from.push(new Int32Array(m).fill(-1));
    for (let j = k; j <= m - (n - 1 - k); j++) {
      if (k === 0) { best[0][j] = cost(0, j) + durCost(0, pauses[j].mid - speechStart); continue; }
      let b = Infinity, bi = -1;
      // Newest first, and no line runs far longer than its words need (keeps long recordings fast).
      for (let i = j - 1; i >= k - 1; i--) {
        if (pauses[j].mid - pauses[i].mid > 4 * expected[k] + 8) break;
        if (!isFinite(best[k - 1][i])) continue;
        const c = best[k - 1][i] + durCost(k, pauses[j].mid - pauses[i].mid);
        if (c < b) { b = c; bi = i; }
      }
      if (bi >= 0) { best[k][j] = b + cost(k, j); from[k][j] = bi; }
    }
  }
  let end = -1, endCost = Infinity;
  for (let j = 0; j < m; j++) {
    const c = best[n - 2][j] + durCost(n - 1, speechEnd - pauses[j].mid);
    if (c < endCost) { endCost = c; end = j; }
  }
  const cuts: number[] = new Array(n - 1);
  for (let k = n - 2, j = end; k >= 0; k--) { cuts[k] = pauses[j].mid; j = from[k][j]; }
  return cuts;
}

const norm = (w: string) => w.toLowerCase().replace(/[’`]/g, "'").replace(/[^a-z0-9]/g, "");

/** Longest common subsequence of the script's words and the heard words: script word index → heard word index. */
function alignWords(script: string[], heard: string[]): Map<number, number> {
  const n = script.length, m = heard.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    L[i][j] = script[i] && script[i] === heard[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  }
  const out = new Map<number, number>();
  for (let i = 0, j = 0; i < n && j < m;) {
    if (script[i] && script[i] === heard[j]) { out.set(i, j); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) i++;
    else j++;
  }
  return out;
}

/** Line boundaries from the heard words: the quietest frame between one line's last word and the next one's first.
 *  Lines with no heard word share the time between their neighbours by word count. */
function cutsFromWords(lines: { text: string; words: number }[], heard: HeardWord[], db: Float64Array, duration: number): { bounds: number[]; heardShare: number[] } {
  const script: string[] = [], owner: number[] = [];
  lines.forEach((l, k) => { for (const w of l.text.split(/\s+/)) { const x = norm(w); if (x) { script.push(x); owner.push(k); } } });
  const map = alignWords(script, heard.map(h => norm(h.w)));
  const first: (number | null)[] = lines.map(() => null), last: (number | null)[] = lines.map(() => null);
  const hits = lines.map(() => 0), counts = lines.map(() => 0);
  script.forEach((_, i) => {
    const k = owner[i]; counts[k]++;
    const j = map.get(i);
    if (j === undefined) return;
    hits[k]++;
    if (first[k] === null) first[k] = heard[j].s;
    last[k] = heard[j].e;
  });
  const quietest = (a: number, b: number) => {
    let best = (a + b) / 2, low = Infinity;
    for (let f = Math.ceil(a / FRAME); f * FRAME <= b && f < db.length; f++) if (db[f] < low) { low = db[f]; best = f * FRAME; }
    return best;
  };
  const n = lines.length;
  const bounds: (number | null)[] = new Array(n + 1).fill(null);
  const firstHeard = first.find(x => x !== null), lastHeard = [...last].reverse().find(x => x !== null);
  bounds[0] = Math.max(0, (firstHeard ?? 0) - 0.15);
  bounds[n] = Math.min(duration, (lastHeard ?? duration) + 0.3);
  for (let k = 1; k < n; k++) {
    const a = last[k - 1], b = first[k];
    if (a === null || b === null) continue;
    bounds[k] = b > a ? quietest(a, b) : (a + b) / 2;
  }
  // Fill unknown boundaries between known ones by word count.
  for (let k = 1; k < n; k++) {
    if (bounds[k] !== null) continue;
    let j = k + 1;
    while (bounds[j] === null) j++;
    const from = bounds[k - 1]!, to = bounds[j]!;
    const w = lines.slice(k - 1, j).map(l => l.words), total = w.reduce((x, y) => x + y, 0) || 1;
    let acc = 0;
    for (let i = k; i < j; i++) { acc += w[i - k]; bounds[i] = from + ((to - from) * acc) / total; }
  }
  return { bounds: bounds.map(b => b!), heardShare: hits.map((h, k) => (counts[k] ? h / counts[k] : 1)) };
}

export interface SplitResult { ranges: ({ lineId: ID } & VoiceRange)[]; check: ID[]; duration: number; notes: string }

/** POST storycuts/voiceover {cutId, assetId, lines: [{id, text}]} → one time range per line. */
export async function splitVoiceover(projectId: string, body: { cutId?: unknown; assetId?: unknown; lines?: unknown }, signal?: AbortSignal): Promise<SplitResult> {
  const project: Project = await readProject(projectId);
  const assetId = typeof body.assetId === "string" ? body.assetId : "";
  const asset = project.assets.find(a => a.id === assetId);
  if (!asset || (asset.kind !== "audio" && asset.kind !== "video")) throw new StorageError("Choose an audio file from this project as the voiceover.", 400);
  const lines = (Array.isArray(body.lines) ? body.lines : [])
    .map(l => (l && typeof l === "object" ? l as { id?: unknown; text?: unknown } : {}))
    .filter(l => typeof l.id === "string" && typeof l.text === "string" && l.text.trim())
    .map(l => ({ id: String(l.id), text: String(l.text), words: Math.max(1, countWords(String(l.text))) }));
  if (!lines.length) throw new StorageError("This production has no script lines yet. Split the script into lines first (Visuals), then match the voiceover.", 400);

  const pcm = await decoded(projectId, assetId, signal);
  const duration = pcm.data.length / 2 / pcm.sampleRate;
  const db = frameDb(pcm);
  const speech = percentile(db, 0.9), floor = percentile(db, 0.1);
  if (speech - floor < 10) throw new ProviderError("The voiceover has no clear pauses (it may be music or very noisy). Record it with a short pause between lines.", 400);
  const threshold = floor + (speech - floor) * 0.3;

  if (lines.length === 1) {
    const { speechStart, speechEnd } = findPauses(db, threshold, 0.2);
    return { ranges: [{ lineId: lines[0].id, start: Math.max(0, speechStart - 0.1), end: Math.min(duration, speechEnd + 0.2) }], check: [], duration, notes: "One line: the whole recording." };
  }
  // By the words first; by the pauses if the speech model can't run (e.g. offline before its first download).
  let listenError = "";
  try {
    const f = await findFile(projectId, assetId);
    const heard = await heardWords(f!.filePath, path.join(projectCacheDir(projectId), "voice", `own-${assetId}.words.json`), () => {}, signal);
    const { bounds, heardShare } = cutsFromWords(lines, heard, db, duration);
    const ranges = lines.map((l, k) => ({ lineId: l.id, start: round(bounds[k]), end: round(Math.max(bounds[k + 1], bounds[k] + 0.2)) }));
    const check = ranges.filter((_, k) => heardShare[k] < 0.5).map(r => r.lineId);
    const heardCount = Math.round(heardShare.reduce((a, x, k) => a + x * lines[k].words, 0));
    return {
      ranges, check, duration,
      notes: `Matched ${lines.length} lines to your voiceover by its words (heard ${heardCount} of ${lines.reduce((a, l) => a + l.words, 0)} script words).${check.length ? ` ${check.length} line${check.length > 1 ? "s were" : " was"} hard to hear and placed by word count: listen to ${check.length > 1 ? "them" : "it"}.` : " Listen to a few lines to check."}`,
    };
  } catch (e) {
    if (signal?.aborted) throw e;
    listenError = e instanceof Error ? e.message : String(e);
  }

  let found = findPauses(db, threshold, 0.2);
  if (found.pauses.length < lines.length - 1) found = findPauses(db, threshold, 0.1);
  if (found.pauses.length < lines.length - 1) {
    throw new ProviderError(`The voiceover has ${found.pauses.length} pauses for ${lines.length} lines. Leave a short pause (half a second) between lines, or check that the recording reads this script.`, 400);
  }
  const cuts = chooseCuts(lines.map(l => l.words), found.pauses, found.speechStart, found.speechEnd);
  const bounds = [Math.max(0, found.speechStart - 0.1), ...cuts, Math.min(duration, found.speechEnd + 0.2)];
  const rate = lines.reduce((a, l) => a + l.words, 0) / (found.speechEnd - found.speechStart);
  const ranges = lines.map((l, k) => ({ lineId: l.id, start: round(bounds[k]), end: round(bounds[k + 1]) }));
  // A piece far shorter or longer than its words need is probably cut in the wrong place.
  const check = ranges.filter((r, k) => {
    const ratio = (r.end - r.start) / (lines[k].words / rate);
    return ratio < 0.55 || ratio > 1.8;
  }).map(r => r.lineId);
  return {
    ranges, check, duration,
    notes: `Matched ${lines.length} lines to ${Math.round(duration)} s of your voiceover at the pauses (listening to the words failed: ${listenError.slice(0, 160)}).${check.length ? ` ${check.length} line${check.length > 1 ? "s look" : " looks"} too short or too long: listen and move the cut if needed.` : " Listen to a few lines to check."}`,
  };
}

const round = (t: number) => Math.round(t * 100) / 100;

/**
 * When each script word of these lines is heard, in seconds from the start of the line's trimmed voice (the file
 * `ownVoiceLine` makes): the voiceover's cached Whisper words (`transcribe.ts`) aligned to the line's words by LCS;
 * unheard words are placed between their neighbours. Lines are left out when the words aren't cached (never
 * transcribes here: that takes minutes). Word i = the i-th word of the line as the edit plan counts them.
 */
/**
 * Whisper's word starts drift around pauses (measured on a 4-minute voiceover: a third of the words after a pause
 * were >0.15 s off, up to 0.6 s): it often starts the word inside the pause, sometimes well after the voice resumes.
 * The first heard word after each pause (>= 0.12 s quiet) is moved to where the voice really starts again. When Whisper
 * was late, the words after it in that breath were late too and move with it; when it was early, only that word was.
 * `times` are seconds in the voiceover file (null = not heard); `db` is the line's 20 ms loudness from `offset`.
 */
function snapToOnsets(times: (number | null)[], db: Float64Array, offset: number): void {
  if (db.length < 10) return;
  const threshold = Math.max(-50, percentile(db, 0.95) - 28);
  const quiet: { from: number; to: number }[] = [];
  let run = -1;
  for (let f = 0; f <= db.length; f++) {
    if (f < db.length && db[f] < threshold) { if (run < 0) run = f; continue; }
    if (run >= 0 && run > 0 && f < db.length && (f - run) * FRAME >= 0.12) quiet.push({ from: offset + run * FRAME, to: offset + f * FRAME });
    run = -1;
  }
  const original = times.slice();
  let used = -1; // each word is snapped once, to the first pause it follows
  quiet.forEach((q, qi) => {
    const k = original.findIndex((t, i) => i > used && t !== null && t > q.from - 0.1);
    if (k < 0) return;
    used = k;
    const delta = q.to - original[k]!;
    if (Math.abs(delta) > 0.7 || Math.abs(delta) < 0.03) return;
    times[k] = q.to;
    if (delta < 0) {
      const next = quiet[qi + 1]?.from ?? Infinity;
      for (let j = k + 1; j < times.length; j++) {
        const t = original[j];
        if (t === null) continue;
        if (t >= next + 0.1) break;
        times[j] = Math.max(q.to + 0.05, t + delta);
      }
    }
  });
  // Keep the order: a word never starts before the one before it.
  let last = -Infinity;
  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    if (t === null) continue;
    if (t < last + 0.05) times[i] = last + 0.05;
    last = times[i]!;
  }
}

export async function ownWordStarts(projectId: string, assetId: ID, lines: { id: ID; range: VoiceRange; text: string }[], signal?: AbortSignal): Promise<Map<ID, number[]>> {
  const out = new Map<ID, number[]>();
  const cache = path.join(projectCacheDir(projectId), "voice", `own-${assetId}.words.json`);
  let heard: HeardWord[];
  try {
    const parsed = JSON.parse(await fs.readFile(cache, "utf8")) as { words?: HeardWord[] };
    heard = Array.isArray(parsed.words) ? parsed.words.filter(w => typeof w?.w === "string" && isFinite(w.s) && isFinite(w.e)) : [];
  } catch {
    return out;
  }
  if (!heard.length || !lines.length) return out;
  const pcm = await decoded(projectId, assetId, signal);
  for (const line of lines) {
    const a = Math.max(0, Math.floor(line.range.start * pcm.sampleRate)) * 2;
    const b = Math.min(pcm.data.length, Math.floor(line.range.end * pcm.sampleRate) * 2);
    if (b - a < pcm.sampleRate * 2 * 0.2) continue; // bytes: mono 16-bit
    const bounds = silenceBounds({ ...pcm, data: pcm.data.subarray(a, b) });
    const origin = line.range.start + (bounds ? bounds.from / pcm.sampleRate : 0);
    const end = line.range.start + (bounds ? bounds.to / pcm.sampleRate : (b - a) / 2 / pcm.sampleRate);
    // Same word split as the edit plan's phrase lookup (storycut.ts phraseWordIndex), so indexes line up.
    const said = (line.text.toLocaleLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? []).map(norm);
    const got = heard.filter(w => w.s >= line.range.start - 0.05 && w.s < line.range.end);
    if (!said.length || !got.length) continue;
    const n = said.length;
    const match = alignWords(said, got.map(w => norm(w.w)));
    const times: (number | null)[] = said.map((_, i) => match.has(i) ? got[match.get(i)!].s : null);
    snapToOnsets(times, frameDb({ ...pcm, data: pcm.data.subarray(a, b) }), line.range.start);
    // Unheard words: evenly between the known neighbours (the voice's own start/end at the edges).
    for (let i = 0; i < n; i++) {
      if (times[i] !== null) continue;
      let p = i - 1; while (p >= 0 && times[p] === null) p--;
      let q = i + 1; while (q < n && times[q] === null) q++;
      const t0 = p >= 0 ? times[p]! : origin, t1 = q < n ? times[q]! : end;
      const i0 = p >= 0 ? p : -1, i1 = q < n ? q : n;
      times[i] = t0 + (t1 - t0) * (i - i0) / (i1 - i0);
    }
    out.set(line.id, times.map(t => Math.max(0, round(t! - origin))));
  }
  return out;
}

/** The line's piece of the voiceover, silence-trimmed, as a WAV in the voice cache (made once per range). */
export async function ownVoiceLine(projectId: string, assetId: ID, range: VoiceRange, voiceDir: string, signal?: AbortSignal): Promise<{ file: string; seconds: number }> {
  const key = createHash("sha1").update(`own|${assetId}|${range.start}|${range.end}`).digest("hex");
  const file = path.join(voiceDir, `${key}.trim.wav`);
  if (!existsSync(file)) {
    const pcm = await decoded(projectId, assetId, signal);
    const a = Math.max(0, Math.floor(range.start * pcm.sampleRate)) * 2;
    const b = Math.min(pcm.data.length, Math.floor(range.end * pcm.sampleRate) * 2);
    if (b - a < pcm.sampleRate * 2 * 0.1) throw new ProviderError("A line's part of the voiceover is shorter than 0.1 s. Match the voiceover again (Voice step).", 400);
    await fs.writeFile(file, trimWavSilence(encodeWav({ ...pcm, data: Buffer.from(pcm.data.subarray(a, b)) })));
  }
  const pcm = parseWav(await fs.readFile(file));
  return { file, seconds: pcm.data.length / (pcm.sampleRate * pcm.channels * 2) };
}
