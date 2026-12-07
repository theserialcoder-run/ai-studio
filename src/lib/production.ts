// Productions: the step-by-step workflow for one video (a "story cut" in the data), in the order a film is made.
// PURE: shared by client and server; no Node or React imports.
import type { Project, ProjectKind, StoryCut } from "./types";

/* ------------------------------------------------------------- project kinds */

export const PROJECT_KINDS: { id: ProjectKind; label: string; hint: string }[] = [
  { id: "channel", label: "Channel", hint: "A YouTube channel: every production is a video" },
  { id: "series", label: "Series", hint: "A series: every production is an episode" },
  { id: "film", label: "Film", hint: "A film: productions are its cuts (film, trailer…)" },
];

/** What one production is called in a project of this kind. */
export function productionNoun(kind: ProjectKind): { one: string; many: string } {
  return kind === "series" ? { one: "episode", many: "episodes" } : kind === "film" ? { one: "cut", many: "cuts" } : { one: "video", many: "videos" };
}

/* ---------------------------------------------------------- edit direction */

/** Starting edit direction for a new production. The creator edits it in the Plan step. */
export const DEFAULT_EDIT_PROMPT = `Keep the script order and narration timing. Do not rewrite the narration.

LOOK
- Short crossfades between most clips; a stronger transition where the topic turns, and a dip to black at the very end.
- A slow, subtle camera move on every clip, varied so two neighbours never move the same way.
- Push in on punchlines and tense moments; pull back on calm moments and the ending.

MUSIC
- Music that follows the mood of each part, around -26 dB under the voice, with short crossfades where the mood changes.

SOUND EFFECTS (around -20 dB, never louder than the voice)
- Only where an action or a joke clearly needs one. Leave breathing room.

TEXT
- Show a few short key phrases on screen at the moment they are spoken. Never full sentences.

Report any sound with no suitable file instead of forcing a bad match.`;

/** The direction older productions used before it was saved with them (the first Brain Glitch edit). */
export const LEGACY_EDIT_PROMPT = `Keep the script order and narration timing. Do not rewrite the narration or download anything.

LOOK
- Short crossfades between most clips; a wipe at "Your brain isn't broken" (the topic turns), and a dip to black at the very end.
- A slow, subtle camera move on every clip, varied so two neighbours never move the same way.
- Push in (zoom in) on the punchlines and the most awkward moments; pull back (zoom out) on the calm ending.

Sound-design this as warm, sarcastic comedy about everyday overthinking.

MUSIC
- From the start until "Your brain isn't broken": a light, playful lo-fi or funky instrumental beat, around -26 dB, continuous under the voice.
- From "Your brain isn't broken" to the end: a calm, warm, soft instrumental, around -24 dB. Crossfade the two tracks over about 3 seconds and fade the calm track out over the last 4 seconds.
- Use two different tracks.

SOUND EFFECTS (around -20 dB, never louder than the voice; skip any that have no matching file)
- "thirty seconds of overthinking": clock ticking
- "on your phone": phone vibration
- "You hit send": message sent swoosh
- "regret being born": record scratch
- "Delivered": message notification
- "No reply": crickets chirping
- "And it doesn't stop": whoosh
- "replays the entire conversation": tape rewind
- "your brain just attacks you": whoosh
- "You too": error beep
- "trip on a flat floor": thud
- "Nobody cared": crickets chirping
- "hits play on that moment": tape rewind
- "Here is the funny truth": shine or magic sparkle
- "So take a breath": deep breath sigh
Add a few more only where a joke clearly needs one, and leave breathing room.

TEXT & REPORTING
Do not add text overlays. Report any sound with no suitable file instead of forcing a bad match.`;

/* -------------------------------------------------------------------- steps */

export type ProductionStepId = "brief" | "script" | "plan" | "voice" | "visuals" | "sound" | "edit" | "review" | "publish";

export const PRODUCTION_STEPS: { id: ProductionStepId; label: string; hint: string }[] = [
  { id: "brief", label: "Brief", hint: "Channel style: the look, music and characters every video shares" },
  { id: "script", label: "Script", hint: "The narration, word for word" },
  { id: "plan", label: "Plan", hint: "How the AI should edit: look, music, sound effects, on-screen text" },
  { id: "voice", label: "Voice", hint: "Who reads the narration and how fast" },
  { id: "visuals", label: "Visuals", hint: "A clip or picture for every line" },
  { id: "sound", label: "Sound", hint: "Music and sound effects the AI can use" },
  { id: "edit", label: "Edit", hint: "The AI builds the edit: Kdenlive project and MP4" },
  { id: "review", label: "Review", hint: "Watch the result and see how well each clip fits" },
  { id: "publish", label: "Publish", hint: "Credits and files for YouTube" },
];

/** "done" = finished, "todo" = still to do, "later" = not built yet (shown, but nothing to do). Brief counts as done when the project has a description and a style brief. */
export type StepState = "done" | "todo" | "later";

/** A line has a clip when its scene still exists. */
export const linesWithClip = (cut: StoryCut) => cut.lines.filter(l => l.sceneId && cut.segments.some(s => s.id === l.sceneId));

/**
 * Where each step stands, from the saved data only (no job state), so the production list and the step bar
 * agree. `edited` = an MP4 render or Kdenlive project exists for this production.
 */
export function stepStates(project: Project, cut: StoryCut, edited: boolean): Record<ProductionStepId, StepState> {
  const spoken = cut.lines.filter(l => l.text.trim());
  const ownAudio = project.assets.some(a => a.kind === "audio" && !a.tags.includes("generated") && !a.tags.includes("voiceover"));
  const visualsDone = spoken.length > 0 && spoken.every(l => l.sceneId && cut.segments.some(s => s.id === l.sceneId));
  return {
    brief: project.style.trim() && project.logline.trim() ? "done" : "todo",
    script: cut.script.trim() ? "done" : "todo",
    plan: cut.editPrompt.trim() ? "done" : "todo",
    voice: cut.voice.voice || cut.voiceoverId ? "done" : "todo",
    visuals: visualsDone ? "done" : "todo",
    sound: ownAudio ? "done" : "todo",
    edit: edited || cut.outputAssetIds.length > 0 ? "done" : "todo",
    review: "todo",
    publish: "todo",
  };
}

/** The step a production is at: the first unfinished one of the main path. */
export function currentStep(states: Record<ProductionStepId, StepState>): ProductionStepId {
  const path: ProductionStepId[] = ["script", "plan", "voice", "visuals", "edit"];
  return path.find(s => states[s] !== "done") ?? "review";
}

/* ---------------------------------------------------------------- Ask AI */

/** What the Ask AI panel may suggest a new text for. Title, script and edit direction belong to the production;
 *  logline and style (the channel's look and tone, "style bible") belong to the project. */
export type AskField = "title" | "script" | "editPrompt" | "logline" | "style";

export const ASK_FIELDS: Record<AskField, { label: string; max: number; scope: "production" | "project"; about: string }> = {
  title: { label: "Title", max: 200, scope: "production", about: "the working title of this production" },
  script: { label: "Script", max: 20000, scope: "production", about: "the narration the voice reads, word for word (no headings or stage directions; bracket notes like (Clips: …) are allowed)" },
  editPrompt: { label: "Edit direction", max: 12000, scope: "production", about: "the direction the AI editor follows, in sections LOOK / MUSIC / SOUND EFFECTS / TEXT, with cues quoting exact phrases of the script" },
  logline: { label: "Project description", max: 500, scope: "project", about: "one sentence: what the channel, series or film is about" },
  style: { label: "Style brief", max: 4000, scope: "project", about: "the look, tone, music, pacing and recurring characters every production shares" },
};

/** One suggested change: `value` is the complete new text of the field. */
export interface AskChange { field: AskField; value: string; why: string }

export interface AskMessage {
  id: string;
  role: "user" | "assistant";
  /** The step the creator was on when asking. */
  step: ProductionStepId;
  content: string;
  changes: AskChange[];
  createdAt: string;
}

/** Per step: the fields the AI may suggest changes to, and example requests (they fill the box, never send). */
export const STEP_AI: Record<ProductionStepId, { fields: AskField[]; starters: string[] }> = {
  brief: { fields: ["style", "logline"], starters: ["Write a style brief for this channel: look, tone, music, recurring characters", "Suggest a sharper one-line description"] },
  script: { fields: ["script", "title"], starters: ["Write a 45-second script about: ", "Tighten my script without changing its meaning", "Suggest 5 titles for this video"] },
  plan: { fields: ["editPrompt"], starters: ["Write the edit direction from my script", "Add sound effects for the jokes", "Which phrases should appear as text on screen?"] },
  voice: { fields: [], starters: ["Which voice and speed fit this script?"] },
  visuals: { fields: [], starters: ["Which lines have weak clips, and what should they show instead?", "Which lines would work better as an AI picture?"] },
  sound: { fields: ["editPrompt"], starters: ["What music and sound effects does this video need?", "Which sounds are missing from my library?"] },
  edit: { fields: ["editPrompt"], starters: ["What will the AI edit do with my direction?", "Make the pacing faster"] },
  review: { fields: [], starters: ["Review this video like a director: what should I fix?"] },
  publish: { fields: ["title"], starters: ["Write a YouTube title, description, chapters and tags", "Give me 3 thumbnail ideas"] },
};
