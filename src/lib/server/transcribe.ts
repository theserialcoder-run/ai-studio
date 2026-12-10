// Speech to text with word times, on the CPU: Whisper base.en (MIT licence, ~80 MB q8) through
// @huggingface/transformers. Used to match an own voiceover to the script lines by its actual words.
// One transcription at a time; the model is loaded per run and freed after it (it's needed once per recording).
// Server-only.
import { promises as fs } from "node:fs";
import path from "node:path";
import { decodeToWav } from "./media";
import { parseWav } from "./ai/audio";
import { processState } from "./processState";
import { dataRoot } from "./storage";

export const WHISPER_MODEL = "Xenova/whisper-base.en";
const RATE = 16000;
/** A stretch this long without a heard word is listened to again on its own (chunked Whisper can skip ~10 s at a chunk edge). */
const GAP = 2.5;

export interface HeardWord { w: string; s: number; e: number }

type Chunk = { text: string; timestamp: [number, number | null] };
type Asr = ((audio: Float32Array, opts: Record<string, unknown>) => Promise<{ chunks?: Chunk[] }>) & { dispose?: () => Promise<void> };

const T = processState("whisper", () => ({ busy: Promise.resolve() as Promise<unknown> }));

/** Every word of the recording with its start and end second. Cached next to the file as JSON (key: size + mtime + model). */
export async function heardWords(filePath: string, cacheFile: string, progress: (m: string) => void = () => {}, signal?: AbortSignal): Promise<HeardWord[]> {
  const st = await fs.stat(filePath);
  const key = `${st.size}:${Math.round(st.mtimeMs)}:${WHISPER_MODEL}`;
  try {
    const c = JSON.parse(await fs.readFile(cacheFile, "utf8")) as { key?: string; words?: HeardWord[] };
    if (c.key === key && Array.isArray(c.words)) return c.words;
  } catch { /* not cached yet */ }

  const run = T.busy.then(async () => {
    const tmp = `${cacheFile}.${process.pid}.16k.wav`;
    let asr: Asr | null = null;
    try {
      await decodeToWav(filePath, tmp, RATE, signal);
      const pcm = parseWav(await fs.readFile(tmp));
      const n = Math.floor(pcm.data.length / 2);
      const audio = new Float32Array(n);
      for (let i = 0; i < n; i++) audio[i] = pcm.data.readInt16LE(i * 2) / 32768;

      progress("Loading the speech model (first use downloads ~80 MB)…");
      const { env, pipeline } = await import("@huggingface/transformers");
      env.cacheDir = path.join(dataRoot(), "models");
      asr = await pipeline("automatic-speech-recognition", WHISPER_MODEL, { dtype: "q8", device: "cpu" }) as unknown as Asr;
      const toWords = (chunks: Chunk[] | undefined, offset: number): HeardWord[] => (chunks ?? []).flatMap(c => {
        const w = c.text.trim();
        const s = offset + (c.timestamp[0] ?? 0);
        const e = offset + (c.timestamp[1] ?? (c.timestamp[0] ?? 0) + 0.3);
        return w ? [{ w, s, e: Math.max(s, e) }] : [];
      });

      progress(`Listening to ${Math.round(n / RATE)} s of your voiceover (about 1–2× its length)…`);
      let words = toWords((await asr(audio, { return_timestamps: "word", chunk_length_s: 30, stride_length_s: 5 })).chunks, 0);
      if (signal?.aborted) throw new Error("Stopped.");

      // Listen again to long silent-looking stretches: chunk edges can drop whole sentences.
      const total = n / RATE;
      const edges = [0, ...words.flatMap(w => [w.s, w.e]), total];
      const gaps: [number, number][] = [];
      for (let i = 0; i + 1 < edges.length; i += 2) if (edges[i + 1] - edges[i] > GAP) gaps.push([edges[i], edges[i + 1]]);
      for (const [a, b] of gaps) {
        for (let from = Math.max(0, a - 0.3); from < b; from += 25) {
          if (signal?.aborted) throw new Error("Stopped.");
          const to = Math.min(total, from + 28, b + 0.3);
          progress(`Listening again to ${from.toFixed(0)}–${to.toFixed(0)} s…`);
          const more = toWords((await asr(audio.slice(Math.round(from * RATE), Math.round(to * RATE)), { return_timestamps: "word" })).chunks, from)
            .filter(w => w.s >= a - 0.05 && w.s < b);
          words = [...words, ...more];
        }
      }
      words.sort((x, y) => x.s - y.s);
      await fs.writeFile(cacheFile, JSON.stringify({ key, words }));
      return words;
    } finally {
      await fs.rm(tmp, { force: true });
      try { await asr?.dispose?.(); } catch { /* ignore */ }
    }
  });
  T.busy = run.catch(() => {});
  return run;
}

