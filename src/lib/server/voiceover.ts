// The creator's own recorded voiceover: one file for the whole script, matched to the script lines by its
// pauses and each line's word count, then cut into one piece per line for the render and the Kdenlive export.
// Nothing is saved here: the split returns time ranges and the client stores them on the lines. Server-only.
import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import type { ID, Project } from "../types";
import { countWords } from "../storyCut";
import { encodeWav, parseWav, trimWavSilence, type Pcm } from "./ai/audio";
import { ProviderError } from "./ai/http";
import { decodeToWav } from "./media";
import { findFile, projectCacheDir, readProject, StorageError } from "./storage";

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
    .map(l => ({ id: String(l.id), words: Math.max(1, countWords(String(l.text))) }));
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
    notes: `Matched ${lines.length} lines to ${Math.round(duration)} s of your voiceover at the pauses.${check.length ? ` ${check.length} line${check.length > 1 ? "s look" : " looks"} too short or too long: listen and move the cut if needed.` : " Listen to a few lines to check."}`,
  };
}

const round = (t: number) => Math.round(t * 100) / 100;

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
