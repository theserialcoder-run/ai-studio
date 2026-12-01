// Local, CPU-only audio-to-text matching for Story Cuts. The model weights are
// cached under data/models and the audio itself never leaves the machine.
import path from "node:path";
import type { ZeroShotAudioClassificationOutput } from "@huggingface/transformers";
import { extractAudioSamples, probeAudioDuration } from "./media";
import { ProviderError, throwIfAborted } from "./ai/http";
import { dataRoot } from "./storage";

const MODEL = "Xenova/clap-htsat-unfused";
const MODEL_REVISION = "c28f2883575e590e04d3146ff0713c2448d691ba";
const SAMPLE_SECONDS = 10;

export interface AudioMatchTarget {
  key: string;
  description: string;
  kind: "music" | "sound effect";
  candidateIds: string[];
}

export interface AudioMatchCandidate {
  id: string;
  name: string;
  file: string;
}

function sampleStarts(duration: number): number[] {
  const length = Math.min(SAMPLE_SECONDS, duration);
  const latest = Math.max(0, duration - length);
  return [...new Set([0, latest / 2, latest].map(start => Math.round(start * 100) / 100))];
}

export async function matchAudioContent(
  candidates: AudioMatchCandidate[],
  targets: AudioMatchTarget[],
  progress: (message: string) => void,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const activeTargets = targets.filter(target => target.candidateIds.length > 0);
  const uniqueIds = new Set(activeTargets.flatMap(target => target.candidateIds));
  const selected = candidates.filter(candidate => uniqueIds.has(candidate.id));
  if (!selected.length || !activeTargets.length) return new Map();
  if (selected.length > 80) {
    throw new ProviderError("Local audio analysis supports up to 80 candidate files. Select a smaller audio group and retry.", 400);
  }
  if (activeTargets.some(target => !target.description.trim())) throw new ProviderError("An audio cue has no description to match.", 502);

  progress("Loading the local audio model (first use downloads about 160 MB)...");
  const { env, pipeline } = await import("@huggingface/transformers");
  env.cacheDir = path.join(dataRoot(), "models");
  const lastProgress = new Map<string, number>();
  const classifier = await pipeline<"zero-shot-audio-classification">(
    "zero-shot-audio-classification",
    MODEL,
    {
      revision: MODEL_REVISION,
      dtype: "q8",
      device: "cpu",
      progress_callback: (event: { status?: string; progress?: number; file?: string }) => {
        if (event.status !== "progress" || typeof event.progress !== "number") return;
        const file = event.file ?? "model file";
        const percent = Math.round(event.progress);
        const previous = lastProgress.get(file) ?? -20;
        if (percent === 100 || percent - previous >= 20) {
          lastProgress.set(file, percent);
          progress(`Downloading local audio model: ${file} ${percent}%`);
        }
      },
    },
  );
  const matches = new Map<string, string>();
  const bestScores = new Map<string, number>();
  try {
    for (const [candidateIndex, candidate] of selected.entries()) {
      throwIfAborted(signal);
      progress(`Analyzing audio locally (${candidateIndex + 1}/${selected.length}): ${candidate.name}`);
      const duration = await probeAudioDuration(candidate.file, signal);
      const starts = sampleStarts(duration);
      const samples: Float32Array[] = [];
      for (const start of starts) {
        throwIfAborted(signal);
        samples.push(await extractAudioSamples(candidate.file, start, Math.min(SAMPLE_SECONDS, duration - start), signal));
      }
      for (const kind of ["music", "sound effect"] as const) {
        const group = activeTargets.filter(target => target.kind === kind && target.candidateIds.includes(candidate.id));
        if (!group.length) continue;
        const result = await classifier(samples, group.map(target => target.description.slice(0, 160)), { hypothesis_template: "Audio containing {}." });
        throwIfAborted(signal);
        if (!Array.isArray(result[0])) {
          throw new ProviderError("The local audio model returned an invalid result. Try again.", 502);
        }
        const perWindow = result as ZeroShotAudioClassificationOutput[][];
        for (let targetIndex = 0; targetIndex < group.length; targetIndex++) {
          const target = group[targetIndex];
          const scores = perWindow.map(window => window[targetIndex]?.score).filter((score): score is number => typeof score === "number" && isFinite(score));
          if (!scores.length) throw new ProviderError("The local audio model omitted a cue match. Try again.", 502);
          const score = target.kind === "sound effect"
            ? Math.max(...scores)
            : scores.reduce((sum, value) => sum + value, 0) / scores.length;
          if (score > (bestScores.get(target.key) ?? -1)) {
            bestScores.set(target.key, score);
            matches.set(target.key, candidate.id);
          }
        }
      }
    }
  } finally {
    await classifier.dispose();
  }
  return matches;
}
