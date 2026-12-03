// PURE: how Story Cuts picks an audio file for a music or sound-effect cue.
// Two kinds of evidence are combined:
//  - sound: CLAP similarity between the cue description and the file's audio, centred on the file's
//    similarity to a fixed bank of generic prompts (some loud files score high on every text);
//  - words: how many of the cue's keywords appear in the file's name, tags or notes.
// No imports, so this file can be checked directly with Node.

export type AudioCueKind = "music" | "sound effect";

/** Generic prompts used to measure each file's baseline similarity. Never change casually: it shifts every score. */
export const BASELINE_PROMPTS = [
  "music", "a song", "a sound effect", "noise", "a person speaking", "a loud sound", "a quiet sound",
  "an electronic sound", "a natural sound", "a mechanical sound", "a musical instrument", "a beep",
];

/** CLAP wording for every prompt (cue descriptions and baseline prompts alike). */
export const clapText = (text: string) => `Audio containing ${text.trim().replace(/[.\s]+$/, "")}.`;

/** Files at least this long count as music unless their tags say otherwise; shorter ones as sound effects. */
export const MUSIC_MIN_SECONDS = 25;

const STOPWORDS = new Set([
  "the", "and", "with", "for", "from", "that", "this", "into", "under", "over", "very", "some", "any",
  "sound", "sounds", "effect", "effects", "sfx", "audio", "noise", "subtle", "soft", "light", "gentle", "short",
  "quick", "small", "little", "brief", "slight", "background", "track", "loop", "clip", "music", "instrumental",
]);

/** A rough stem, so "ticking" matches "tick" and "notifications" matches "notification". */
function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** Keywords of a cue description worth looking for in file names. */
export function cueKeywords(description: string): string[] {
  // "lo-fi" → "lofi", "feel-good" → "feelgood": names and tags are compared letters-only, and "lo"/"fi" alone are too short.
  const words = description.toLowerCase().replace(/([a-z]+)-(?=[a-z])/g, "$1").match(/[a-z]+/g) ?? [];
  return [...new Set(words.filter(w => w.length >= 3 && !STOPWORDS.has(w)).map(stem))];
}

/** Letters only, so "freesound_community-taperewind" still contains "tape" and "rewind". */
export function nameText(parts: string[]): string {
  return parts.join(" ").toLowerCase().replace(/\.[a-z0-9]{2,4}$/, "").replace(/[^a-z]+/g, "");
}

/** Spellings sound libraries use for the same thing. */
const SYNONYMS: Record<string, string[]> = {
  whoosh: ["woosh"], woosh: ["whoosh"], // spelling only: "swoosh" stays its own word, or "message sent swoosh" picks any whoosh
  ding: ["chime"], chime: ["ding"], laugh: ["laughter"], laughter: ["laugh"],
};

/** Share of the cue's keywords found in the file's name, tags and notes (0–1). */
export function nameScore(description: string, fileText: string): number {
  const keys = cueKeywords(description);
  if (!keys.length || !fileText) return 0;
  return keys.filter(k => [k, ...(SYNONYMS[k] ?? [])].some(word => fileText.includes(word))).length / keys.length;
}

/** Music or sound effect: a "music"/"sfx" tag wins, otherwise the length decides. */
export function fileKind(durationSec: number, tags: string[]): AudioCueKind {
  const t = tags.map(tag => tag.toLowerCase().trim());
  if (t.some(tag => tag === "music" || tag === "song" || tag === "bgm")) return "music";
  if (t.some(tag => tag === "sfx" || tag === "sound effect" || tag === "sound-effect" || tag === "effect")) return "sound effect";
  return durationSec >= MUSIC_MIN_SECONDS ? "music" : "sound effect";
}

export function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

export function normalize(v: ArrayLike<number>): number[] {
  const n = Math.sqrt(dot(v, v)) || 1;
  return Array.from(v, x => x / n);
}

/** Sound similarity of one file to one cue: music averages its windows (the whole track should fit), effects take the best window. */
export function soundScore(windows: number[][], text: number[], kind: AudioCueKind): number {
  const sims = windows.map(w => dot(w, text));
  if (!sims.length) return -1;
  return kind === "music" ? sims.reduce((a, b) => a + b, 0) / sims.length : Math.max(...sims);
}

/** The file's average similarity to the baseline prompts (its "scores high on everything" level). */
export function baseline(windows: number[][], bank: number[][]): number {
  if (!bank.length || !windows.length) return 0;
  return bank.reduce((sum, t) => sum + soundScore(windows, t, "music"), 0) / bank.length;
}

/** Weight of a full name match, in sound-score units. */
export const NAME_WEIGHT = 0.4;
/** At least half the cue's keywords in the name/tags/notes counts as a match on its own. */
export const MIN_NAME_FOR_MATCH = 0.5;
/**
 * Sound-only thresholds, calibrated on a real 66-file library (Dec 2026). Any fitting instrumental works for
 * music, so its bar is low. For effects CLAP alone confuses similar sounds (car horn → phone vibration scored
 * 0.48 / +0.33), so without a name match only a very strong sound match is used; otherwise the cue is reported
 * missing rather than filled with a wrong sound.
 */
export const MIN_SOUND: Record<AudioCueKind, { sound: number; aboveBaseline: number }> = {
  "music": { sound: 0.2, aboveBaseline: 0.1 },
  "sound effect": { sound: 0.45, aboveBaseline: 0.35 },
};

export interface ScoredFile { id: string; name: string; sound: number; aboveBaseline: number; words: number; total: number }

export function scoreFile(id: string, name: string, sound: number, base: number, words: number): ScoredFile {
  const aboveBaseline = sound - base;
  return { id, name, sound, aboveBaseline, words, total: aboveBaseline + NAME_WEIGHT * words };
}

export function acceptable(s: ScoredFile, kind: AudioCueKind): boolean {
  const min = MIN_SOUND[kind];
  return s.words >= MIN_NAME_FOR_MATCH || (s.sound >= min.sound && s.aboveBaseline >= min.aboveBaseline);
}

export interface CueChoice { key: string; pick: ScoredFile | null; closest: ScoredFile | null }

/** A different file is preferred for a repeated sound only when it scores at most this much below the best. */
export const VARIETY_MARGIN = 0.25;

/**
 * Picks a file per cue. Music cues get different tracks when another acceptable one exists (a crossfade to the
 * same song is pointless). Sound effects prefer a file not used yet when a close alternative exists, so asking for
 * "tape rewind" twice gives two different rewinds if the library has them (a file whose name matches as well as the
 * first pick's also counts as close); otherwise the file repeats. Cues are
 * filled strongest-first so a weak cue can't take the file a strong one needs.
 */
export function assignCues(cues: { key: string; kind: AudioCueKind; ranked: ScoredFile[] }[]): Map<string, CueChoice> {
  const order = [...cues].sort((a, b) => (b.ranked[0]?.total ?? -9) - (a.ranked[0]?.total ?? -9));
  const used: Record<AudioCueKind, Set<string>> = { "music": new Set(), "sound effect": new Set() };
  const out = new Map<string, CueChoice>();
  for (const cue of order) {
    const ok = cue.ranked.filter(s => acceptable(s, cue.kind));
    const best = ok[0] ?? null;
    const fresh = ok.find(s => !used[cue.kind].has(s.id));
    const pick = !best ? null
      : cue.kind === "music" ? fresh ?? best
        : fresh && (fresh.total >= best.total - VARIETY_MARGIN || fresh.words >= Math.min(1, best.words)) ? fresh : best;
    if (pick) used[cue.kind].add(pick.id);
    out.set(cue.key, { key: cue.key, pick, closest: cue.ranked[0] ?? null });
  }
  return out;
}
