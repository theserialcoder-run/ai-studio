// PURE helpers for Story Cuts, shared by the browser and the server.
import type { Asset, ID, OnlineSource, StoryCastMember, StoryCutLine, StoryCutSegment } from "./types";
import type { FootageCandidate } from "./library";

export interface StoryStyle { id: string; label: string; footage: string; prompt: string }

/** Story presets. `footage` hints which free footage suits them. */
export const STORY_STYLES: StoryStyle[] = [
  { id: "life-lesson", label: "Life lesson", footage: "Stock or classics",
    prompt: "A heartfelt, grounded story with a clear life lesson, told in third person by a calm, warm narrator. It ends with a quiet, memorable moral." },
  { id: "stranger", label: "A stranger changed my life", footage: "Modern stock footage",
    prompt: "A first-person, true-story-feeling (but fictional) account of an unexpected encounter with a stranger that changed the narrator's life. Emotional, specific details, a turn in the middle, a touching ending." },
  { id: "love", label: "Love story", footage: "Stock or classics",
    prompt: "A tender love story with longing, a misunderstanding or obstacle, and a bittersweet or hopeful ending. Third person, intimate tone." },
  { id: "confession", label: "Confession", footage: "Modern stock footage",
    prompt: "A first-person confession in the style of an anonymous online story: \"I never told anyone this…\". Present day, conversational, builds tension, ends with a twist or reveal." },
  { id: "noir", label: "Noir crime", footage: "Black-and-white classics",
    prompt: "A hard-boiled film-noir crime story narrated in first person by a weary narrator: rain, bad decisions, betrayal, and a twist at the end. Short punchy sentences." },
  { id: "eerie", label: "Eerie tale", footage: "Classic horror / night footage",
    prompt: "A slow-building, unsettling tale told like a campfire story. Suggest rather than show; no gore. End with a chilling twist." },
  { id: "fable", label: "Fable", footage: "Silent films / classics",
    prompt: "A timeless fable told by an old storyteller (\"Long ago…\"), simple and rhythmic, with a clear moral at the end." },
  { id: "custom", label: "Custom (use my instructions)", footage: "Any", prompt: "" },
];

export const styleById = (id: string) => STORY_STYLES.find(s => s.id === id) ?? STORY_STYLES[0];

/** Narration words that fit comfortably in `seconds` at a voice speed (Kokoro ≈ 2.5 words/s at 1×). */
export function wordBudget(seconds: number, speed = 1): number {
  return Math.max(0, Math.floor(seconds * 2.4 * speed));
}

export function countWords(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

export const segmentLength = (s: Pick<StoryCutSegment, "start" | "end">) => Math.max(0, s.end - s.start);

export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Estimated speaking time of a narration line, plus a short pause (matches the render's voice pad). */
export function speakSeconds(text: string, speed = 1): number {
  const words = countWords(text);
  return words ? words / (2.4 * speed) + 0.5 : 0;
}

/**
 * The part of its scene a script line uses: from `offset` for as long as the voice (min 2 s).
 * `from` never goes so late that the piece would run past the scene's end, unless the line is longer than the scene.
 */
export function linePiece(offset: number, sceneLength: number, text: string, speed = 1): { from: number; to: number; overruns: boolean } {
  const need = Math.max(2, speakSeconds(text, speed));
  const from = Math.round(Math.min(Math.max(0, offset), Math.max(0, sceneLength - need)) * 10) / 10;
  return { from, to: from + need, overruns: from + need > sceneLength + 0.05 };
}

/* ---------------------------------------------------------------- jobs */

/** "auto" = script mode in one go: detect (if needed) → describe → cast (if empty) → match → check. "check" = the AI looks at each chosen clip's frames and pins the moment. */
export type StoryJobKind = "detect" | "describe" | "render" | "auto" | "stock" | "check" | "kdenlive" | "footage-search" | "restock" | "imagine" | "ytclips";

export interface StoryFootageSearch {
  query: string;
  why: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  results: FootageCandidate[];
  error: string | null;
}

export interface KdenliveEditPlan {
  music: {
    assetId: ID;
    description: string;
    startSec: number;
    endSec: number;
    volumeDb: number;
    fadeInSec: number;
    fadeOutSec: number;
    /** Where in the file the music starts (default 0: its beginning), e.g. to begin a dramatic track at its climax. */
    fromSec?: number;
  }[];
  soundEffects: {
    assetId: ID;
    description: string;
    lineId: ID;
    phrase: string;
    volumeDb: number;
    /** Seconds the sound plays (default: until its line ends). */
    durationSec?: number;
    /** "after": the sound lands right after the phrase's last word (a rimshot after the punchline); default on its first word. */
    at?: "start" | "after";
  }[];
  textCues: {
    lineId: ID;
    phrase: string;
    text: string;
    durationSec: number;
    /** "glow" (default when absent): cream text with an orange glow; "neon": a neon sign, for a rare special moment. */
    style?: "glow" | "neon";
    /** Where on screen, so it never covers a face: "top", "middle", "low" (default, about 70% down) or "bottom". */
    position?: CaptionPosition;
  }[];
  karaoke: boolean;
  /** Default transition at every cut (a shot's `transitionIn` overrides it). */
  transition: TransitionStyle;
  /** "auto": every clip gets a slow camera move (varied: zooms and pans); "none": still frames unless a shot asks. Absent in plans made before motion existed. */
  motion?: "auto" | "none";
  motionStrength?: MotionStrength;
  /** Per-line overrides: the transition into the line's clip, its camera move and that move's strength. */
  shots?: { lineId: ID; transitionIn?: TransitionStyle; move?: CameraMove; strength?: MotionStrength }[];
  /** Pauses after a line, so the video breathes: "hold" keeps the line's picture on screen after the voice, "blank" cuts
   *  to a dark screen. Either can carry a caption (the narration's own words) and a sound from the library. */
  beats?: KdenliveBeat[];
  /** Breathing room for a fast narration: "sentenceSec" of silence is cut into your own voiceover between the
   *  sentences of a line (at the quietest moment between the words), "lineSec" is added after every line. */
  pauses?: { sentenceSec?: number; lineSec?: number };
}

export interface KdenliveBeat {
  afterLineId: ID;
  /** 0.4–4 s */
  seconds: number;
  screen: "hold" | "blank";
  text?: string;
  style?: "glow" | "neon";
  sound?: { assetId: ID; description: string; volumeDb: number };
}

export const CAPTION_POSITIONS = ["top", "middle", "low", "bottom"] as const;
export type CaptionPosition = typeof CAPTION_POSITIONS[number];
/** Caption centre line (y, 1080p) for each position. */
export const CAPTION_Y: Record<CaptionPosition, number> = { top: 175, middle: 540, low: 760, bottom: 905 };

/** Transitions the Kdenlive export can build. Wipes use Kdenlive's luma patterns (dissolve if they aren't installed). */
export const TRANSITION_STYLES = ["crossfade", "cut", "dip-to-black", "wipe-left", "wipe-right", "wipe-up", "wipe-down", "circle", "clock"] as const;
export type TransitionStyle = typeof TRANSITION_STYLES[number];
/** Slow camera moves on a clip (Kdenlive Transform effect, keyframed). "pan-left" = the view travels left. */
export const CAMERA_MOVES = ["zoom-in", "zoom-out", "pan-left", "pan-right", "pan-up", "pan-down", "none"] as const;
export type CameraMove = typeof CAMERA_MOVES[number];
export const MOTION_STRENGTHS = ["subtle", "medium", "strong"] as const;
export type MotionStrength = typeof MOTION_STRENGTHS[number];

export interface KdenliveBlueprintDraft {
  key: string;
  provider: string;
  response: Record<string, unknown>;
}

/**
 * Image models Story Cuts may use for weak lines: only ones whose licence allows a monetized channel.
 * FLUX.2 [dev]/[klein 9B] are left out (non-commercial weights licence).
 */
export const STORY_IMAGE_PROVIDERS: { id: string; licence: string }[] = [
  { id: "cloudflare-flux-2-klein-4b", licence: "FLUX.2 [klein] 4B: Apache-2.0, commercial use OK. Uses your character's reference images (up to 3) for the same face in every picture." },
  { id: "comfyui-z-image", licence: "Z-Image Turbo: Apache-2.0, commercial use OK." },
  { id: "cloudflare-flux-1-schnell", licence: "FLUX.1 [schnell]: Apache-2.0, commercial use OK. It makes square pictures, which are cropped to 16:9 (top and bottom are lost)." },
  { id: "gemini-image", licence: "Gemini API terms: Google doesn't claim the images; commercial use allowed." },
];

export const DEFAULT_IMAGE_STYLE = "Cinematic realistic photo, natural light, shallow depth of field, warm colour grade, 16:9 film still. No text, captions or logos.";

/** One-click looks for story pictures (the text stays editable). */
export const IMAGE_STYLE_PRESETS: { id: string; label: string; style: string }[] = [
  { id: "cinematic", label: "Cinematic photo", style: DEFAULT_IMAGE_STYLE },
  { id: "anime", label: "Anime", style: "Anime illustration, modern TV anime style, cel shading, clean line art, expressive faces, vibrant colours, detailed painted background, soft lighting, 16:9 frame. No text, captions, speech bubbles or logos." },
  { id: "anime-film", label: "Anime film", style: "Hand-painted anime film still, soft watercolour backgrounds, warm sunlight, gentle colours, detailed clouds and scenery, cinematic 16:9 composition. No text, captions or logos." },
  { id: "comic", label: "Comic", style: "Bold comic book illustration, thick ink outlines, halftone shading, saturated colours, dynamic angles, 16:9 panel. No text, captions, speech bubbles or logos." },
  { id: "3d-cartoon", label: "3D cartoon", style: "Stylised 3D animated film still, soft global illumination, rounded friendly characters, expressive faces, colourful set, 16:9. No text, captions or logos." },
];

export interface StoryJob {
  id: ID;
  kind: StoryJobKind;
  cutId: ID;
  cutTitle: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  cancelRequested?: boolean;
  /** kdenlive: build a footage timeline without generating narration. */
  skipVoice?: boolean;
  /** kdenlive: AI-review the suggested clips before building the timeline. */
  aiEdit?: boolean;
  /** kdenlive: creator direction for the AI clip review. */
  editPrompt?: string;
  /** kdenlive: compare actual audio samples to the blueprint using local CLAP. */
  analyzeAudio?: boolean;
  /** kdenlive: "auto", "selected", "none", or the project audio asset ID chosen by the user. */
  musicChoice?: "auto" | "selected" | "none" | ID;
  /** kdenlive: optional candidate IDs when musicChoice is "selected". */
  musicCandidates?: ID[];
  /** kdenlive: validated prompt-driven additions to the timeline. */
  editPlan?: KdenliveEditPlan;
  /** kdenlive: validated Gemini blueprint, saved before local audio analysis for retries. */
  blueprintDraft?: KdenliveBlueprintDraft;
  /** kdenlive AI edit: review every line's clip again instead of keeping lines already checked. */
  recheckClips?: boolean;
  /** AI edit: keep every line's clip as chosen (no AI clip review); the AI plans only sound, music and the look. */
  keepClips?: boolean;
  /** Kdenlive export (API only): don't open Kdenlive when the project is written. */
  noOpen?: boolean;
  /** AI edit: a plan written outside the app (same JSON as the AI's answer), used instead of asking the text AI. */
  readyPlan?: Record<string, unknown>;
  /** When the plan was reused from an earlier AI edit (its finish time). */
  reusedPlanFrom?: string;
  /** stock: the saved `lines` hold the whole script (finished lines + the rest unchanged), so a stopped run can be imported. */
  linesComplete?: boolean;
  /** check: ids of the lines this check (and the interrupted checks it resumed) rated, so Resume skips only those. */
  checkedIds?: ID[];
  /** check: true = every line; false = only lines without a rating (absent on older jobs, which checked every line). */
  recheckAll?: boolean;
  /** restock / imagine: also replace lines rated loose (not only poor). */
  includeLoose?: boolean;
  /** imagine: the image provider and the look every picture shares. */
  imageProvider?: string;
  imageStyle?: string;
  /** ytclips / stock: only Creative Commons videos. */
  ccOnly?: boolean;
  /** stock: where it looked (Pixabay, YouTube, or Pixabay then YouTube for poor fits). */
  onlineSource?: OnlineSource;
  error: string | null;
  notes: string;
  createdAt: string;
  finishedAt: string | null;
  activityLog?: { at: string; message: string }[];
  /** detect: the new scene list (replaces the cut's segments). */
  segments?: StoryCutSegment[];
  /** describe: segment id → description (also kept on failure, for partial results). */
  descriptions?: Record<ID, string>;
  /** render: the finished video. */
  output?: Asset;
  /** kdenlive: absolute path of the exported .kdenlive project. */
  kdenlive?: string;
  /** auto: the suggested cast (only when the cut had none). */
  cast?: StoryCastMember[];
  /** auto / stock / check: the script timeline. */
  lines?: StoryCutLine[];
  /** stock: downloaded clips to add to the asset library (their segments are in `segments`). */
  assets?: Asset[];
  /** footage-search: planned searches and their results, updated as each query completes. */
  footageSearches?: StoryFootageSearch[];
  footageLinks?: string[];
  footageBy?: string;
}

export type StoryJobView = StoryJob & { progress: string | null; activityLog: { at: string; message: string }[] };

export interface StoryDraft {
  title: string;
  summary: string;
  narrations: Record<ID, string>;
  skips: ID[];
}
