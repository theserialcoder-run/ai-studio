// Local, CPU-only audio-to-text matching for Story Cuts. The model weights are cached under data/models and
// the audio itself never leaves the machine. Each file's sound analysis (CLAP audio embeddings) is cached in
// data/cache/clap/, so only new or changed files are analysed on later runs. The scoring rules live in the
// pure module lib/audioMatch.ts.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Tensor } from "@huggingface/transformers";
import {
  assignCues, BASELINE_PROMPTS, baseline, clapText, nameScore, nameText, normalize, scoreFile, soundScore,
  type AudioCueKind, type ScoredFile,
} from "../audioMatch";
import { extractAudioSamples, probeAudioDuration } from "./media";
import { ProviderError, throwIfAborted } from "./ai/http";
import { dataRoot } from "./storage";

const MODEL = "Xenova/clap-htsat-unfused";
const MODEL_REVISION = "c28f2883575e590e04d3146ff0713c2448d691ba";
const SAMPLE_SECONDS = 10;
const SAMPLE_RATE = 48000;
const CACHE_VERSION = 1;

export interface AudioMatchTarget {
  key: string;
  description: string;
  kind: AudioCueKind;
  candidateIds: string[];
}

export interface AudioMatchCandidate {
  id: string;
  name: string;
  file: string;
  tags: string[];
  notes: string;
}

/** `assetId` is null when nothing fits well enough; `closest` then names the best (rejected) file. */
export interface AudioMatch {
  assetId: string | null;
  why: string;
  closest: string | null;
}

interface SoundIndex { v: number; duration: number; windows: number[][] }

function sampleStarts(duration: number): number[] {
  const length = Math.min(SAMPLE_SECONDS, duration);
  const latest = Math.max(0, duration - length);
  return [...new Set([0, latest / 2, latest].map(start => Math.round(start * 100) / 100))];
}

async function cacheFile(file: string): Promise<string> {
  const stat = await fs.stat(file);
  const key = createHash("sha1").update(`${CACHE_VERSION}|${MODEL_REVISION}|${file}|${stat.size}|${stat.mtimeMs}`).digest("hex");
  return path.join(dataRoot(), "cache", "clap", `${key}.json`);
}

async function readIndex(file: string): Promise<SoundIndex | null> {
  try {
    const data = JSON.parse(await fs.readFile(await cacheFile(file), "utf8")) as SoundIndex;
    const ok = data.v === CACHE_VERSION && typeof data.duration === "number" && Array.isArray(data.windows) && data.windows.length > 0
      && data.windows.every(w => Array.isArray(w) && w.length > 0 && w.every(x => typeof x === "number"));
    return ok ? data : null;
  } catch {
    return null;
  }
}

async function writeIndex(file: string, index: SoundIndex): Promise<void> {
  const target = await cacheFile(file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ ...index, windows: index.windows.map(w => w.map(x => Math.round(x * 1e5) / 1e5)) }));
  await fs.rename(tmp, target);
}

type ClapInputs = Record<string, unknown>;
interface Clap {
  tokenize(texts: string[]): ClapInputs;
  features(audio: Float32Array): Promise<ClapInputs>;
  run(inputs: ClapInputs): Promise<{ text_embeds: Tensor; audio_embeds: Tensor }>;
  dispose(): Promise<unknown>;
}

async function loadClap(progress: (message: string) => void): Promise<Clap> {
  progress("Loading the local audio model (first use downloads about 160 MB)...");
  const { env, AutoTokenizer, AutoProcessor, ClapModel } = await import("@huggingface/transformers");
  env.cacheDir = path.join(dataRoot(), "models");
  const lastProgress = new Map<string, number>();
  const progress_callback = (event: { status?: string; progress?: number; file?: string }) => {
    if (event.status !== "progress" || typeof event.progress !== "number") return;
    const file = event.file ?? "model file";
    const percent = Math.round(event.progress);
    const previous = lastProgress.get(file) ?? -20;
    if (percent === 100 || percent - previous >= 20) {
      lastProgress.set(file, percent);
      progress(`Downloading local audio model: ${file} ${percent}%`);
    }
  };
  const options = { revision: MODEL_REVISION, progress_callback };
  const tokenizer = await AutoTokenizer.from_pretrained(MODEL, options);
  const processor = await AutoProcessor.from_pretrained(MODEL, options);
  const model = await ClapModel.from_pretrained(MODEL, { ...options, dtype: "q8", device: "cpu" });
  return {
    tokenize: texts => tokenizer(texts, { padding: true, truncation: true }) as ClapInputs,
    features: async audio => await processor(audio) as ClapInputs,
    run: async inputs => await model(inputs) as { text_embeds: Tensor; audio_embeds: Tensor },
    dispose: () => model.dispose(),
  };
}

function rows(tensor: Tensor): number[][] {
  const [count, size] = tensor.dims;
  const data = tensor.data as Float32Array;
  return Array.from({ length: count }, (_, i) => normalize(data.subarray(i * size, (i + 1) * size)));
}

/**
 * Picks the best file for each cue by sound (CLAP, compared fairly across files) and by name/tags/notes.
 * A cue with no convincing match comes back with `assetId: null` instead of a wrong sound.
 */
export async function matchAudioContent(
  candidates: AudioMatchCandidate[],
  targets: AudioMatchTarget[],
  progress: (message: string) => void,
  signal: AbortSignal,
): Promise<Map<string, AudioMatch>> {
  const activeTargets = targets.filter(target => target.candidateIds.length > 0);
  const uniqueIds = new Set(activeTargets.flatMap(target => target.candidateIds));
  const selected = candidates.filter(candidate => uniqueIds.has(candidate.id));
  const out = new Map<string, AudioMatch>(targets.map(t => [t.key, { assetId: null, why: "", closest: null }]));
  if (!selected.length || !activeTargets.length) return out;
  if (selected.length > 80) {
    throw new ProviderError("Local audio analysis supports up to 80 candidate files. Select a smaller audio group and retry.", 400);
  }
  if (activeTargets.some(target => !target.description.trim())) throw new ProviderError("An audio cue has no description to match.", 502);

  const clap = await loadClap(progress);
  const index = new Map<string, SoundIndex>();
  try {
    const texts = [...activeTargets.map(t => t.description.slice(0, 160)), ...BASELINE_PROMPTS].map(clapText);
    const textEmbeds = rows((await clap.run({ ...clap.tokenize(texts), ...(await clap.features(new Float32Array(SAMPLE_RATE))) })).text_embeds);
    const cueEmbeds = textEmbeds.slice(0, activeTargets.length);
    const bank = textEmbeds.slice(activeTargets.length);

    const dummyText = clap.tokenize([clapText("audio")]);
    let analysed = 0;
    for (const [i, candidate] of selected.entries()) {
      throwIfAborted(signal);
      const saved = await readIndex(candidate.file);
      if (saved) { index.set(candidate.id, saved); continue; }
      analysed++;
      progress(`Listening to your audio locally (${i + 1}/${selected.length}): ${candidate.name}`);
      const duration = await probeAudioDuration(candidate.file, signal);
      const windows: number[][] = [];
      for (const start of sampleStarts(duration)) {
        throwIfAborted(signal);
        const samples = await extractAudioSamples(candidate.file, start, Math.min(SAMPLE_SECONDS, duration - start), signal);
        windows.push(rows((await clap.run({ ...dummyText, ...(await clap.features(samples)) })).audio_embeds)[0]);
      }
      const entry = { v: CACHE_VERSION, duration, windows };
      index.set(candidate.id, entry);
      await writeIndex(candidate.file, entry).catch(() => {}); // the cache only saves time; a failed write isn't fatal
    }
    progress(analysed
      ? `Matched sounds: analysed ${analysed} new file${analysed === 1 ? "" : "s"}, reused ${selected.length - analysed} saved.`
      : `Matched sounds using the saved analysis of ${selected.length} files.`);

    const byId = new Map(selected.map(c => [c.id, c]));
    const baselines = new Map([...index].map(([id, entry]) => [id, baseline(entry.windows, bank)]));
    const ranked = activeTargets.map((target, t) => ({
      key: target.key,
      kind: target.kind,
      ranked: target.candidateIds.flatMap((id): ScoredFile[] => {
        const c = byId.get(id), entry = index.get(id);
        if (!c || !entry) return [];
        const words = nameScore(target.description, nameText([c.name, ...c.tags, c.notes]));
        return [scoreFile(id, c.name, soundScore(entry.windows, cueEmbeds[t], target.kind), baselines.get(id) ?? 0, words)];
      }).sort((a, b) => b.total - a.total),
    }));
    for (const [key, choice] of assignCues(ranked)) {
      const pick = choice.pick;
      out.set(key, {
        assetId: pick?.id ?? null,
        why: !pick ? "" : pick.words >= 0.5 && pick.aboveBaseline >= 0.1 ? "name and sound" : pick.words >= 0.5 ? "name" : "sound",
        closest: choice.closest?.name ?? null,
      });
    }
    return out;
  } finally {
    await clap.dispose();
  }
}
