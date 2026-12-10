// Domain model for a Wonderboy project. One Project document holds everything
// that belongs to a film. Uploaded files live on disk next to the document and
// are referenced from records by asset ID (see src/lib/server/storage.ts).

export const SCHEMA_VERSION = 1;

export type ID = string;

export type AssetKind = "image" | "video" | "audio" | "document" | "other";

export interface Asset {
  id: ID;
  name: string; // original / display file name
  kind: AssetKind;
  mimeType: string;
  size: number; // bytes
  fileName: string; // stored file name inside the project's files/ folder
  tags: string[];
  notes: string;
  createdAt: string;
  /** Set when the file is a hard link to a Video Library video (shares its cached scene scans). */
  libraryId?: ID;
}

export interface Script {
  id: ID;
  title: string;
  content: string; // full screenplay text
  createdAt: string;
  updatedAt: string;
}

export interface Scene {
  id: ID;
  scriptId: ID;
  heading: string; // slugline, e.g. "INT. KITCHEN - NIGHT"
  title: string;
  description: string;
  dialogue: string; // dialogue & action text for the scene
  characterIds: ID[];
  locationId: ID | null;
  createdAt: string;
  updatedAt: string;
}

export type ShotStatus = "Planning" | "Ready" | "In progress" | "Done";
export const SHOT_STATUSES: ShotStatus[] = ["Planning", "Ready", "In progress", "Done"];

/** A character appearing in a shot, optionally in a specific wardrobe/appearance variation. */
export interface ShotCharacterRef {
  characterId: ID;
  variationId: ID | null;
}

export interface Shot {
  id: ID;
  sceneId: ID | null; // null = unassigned
  title: string;
  description: string;
  cameraAngle: string;
  cameraMovement: string;
  framing: string;
  lighting: string;
  mood: string;
  durationSec: number | null;
  status: ShotStatus;
  notes: string;
  characters: ShotCharacterRef[];
  locationId: ID | null;
  locationAngleId: ID | null;
  assetIds: ID[]; // extra reference assets (storyboard frames, props, mood images…)
  generatedAssetIds: ID[]; // AI-generated images/videos ("takes") for this shot
  createdAt: string;
  updatedAt: string;
}

/** Wardrobe / appearance variation. Identity fields stay on the Character. */
export interface CharacterVariation {
  id: ID;
  name: string;
  description: string;
  assetIds: ID[];
}

export interface Character {
  id: ID;
  name: string;
  description: string;
  appearance: string; // canonical physical appearance (identity)
  clothing: string; // default wardrobe
  personality: string;
  notes: string;
  referenceAssetIds: ID[]; // canonical identity references
  primaryAssetId: ID | null;
  variations: CharacterVariation[];
  createdAt: string;
  updatedAt: string;
}

/** A camera angle / view of a location. */
export interface LocationAngle {
  id: ID;
  name: string;
  description: string;
  assetIds: ID[];
}

export interface Location {
  id: ID;
  name: string;
  description: string;
  architecture: string;
  environment: string;
  layout: string;
  lighting: string;
  visualDetails: string; // fixed details that must not change
  referenceAssetIds: ID[];
  primaryAssetId: ID | null;
  angles: LocationAngle[];
  createdAt: string;
  updatedAt: string;
}

export interface ActivityEntry {
  id: ID;
  at: string;
  message: string;
}

/* ------------------------------------------------------------- Story Cuts */
// A narrated edit: existing footage (stock / public-domain films) cut into scenes,
// with a new AI-written story told over them by a voiceover.

export interface StoryCutSource {
  assetId: ID; // a video asset
  start: number | null; // optional range in seconds (long films)
  end: number | null;
}

export interface StoryCutSegment {
  id: ID;
  assetId: ID; // source video
  start: number; // seconds in the source
  end: number;
  frames: string[]; // keyframe names in the project's cache (GET …/storycuts/frames/<name>)
  description: string; // what is on screen (AI or user)
  narration: string; // voiceover for this segment ("" = pause)
  skip: boolean;
}

/** A free stock clip or photo found for a line (stock mode). Only the chosen one is downloaded. */
export interface StockOption {
  id: string; // provider id, e.g. "pexels-video-123"
  kind: "video" | "photo";
  thumb: string; // keyframe name in the project cache
  duration: number; // seconds (0 for photos)
  width: number;
  height: number;
  pageUrl: string; // page on the stock site (for credits)
  author: string;
  authorUrl: string;
  fileUrl: string; // download link (video links can expire; re-fetched by id)
  query: string; // search that found it
}

export type OnlineSource = "mixed" | "pixabay" | "youtube";

/** Script/stock mode: one narration line shown over one chosen scene. */
export interface StoryCutLine {
  id: ID;
  text: string; // narration
  sceneId: ID | null; // chosen segment (from `segments`)
  options: ID[]; // script mode: AI-suggested alternative scenes, best first
  offset: number; // script mode: seconds into the chosen scene where the clip starts
  fit: "" | "good" | "loose" | "poor"; // script mode: the AI's check of the clip's frames ("" = not checked)
  fitNote?: string; // script mode: the judge's reason, "line: … · clip: …" (absent for older checks)
  /** The creator's own picture prompt for "AI picture": used word for word instead of the plan's or the AI's prompt. */
  picturePrompt?: string;
  query: string; // stock mode: what to search for
  stock: StockOption[]; // stock mode: found clips, best first
  /** Scene plan: what this line's picture shows (framing, action, expression), written by the AI, editable. */
  shot?: string;
  /** Scene plan: draw an AI picture, or look for a stock clip (real, concrete things stock sites have). */
  visual?: "picture" | "stock";
  /** Own voiceover: this line's part of `StoryCut.voiceoverId`, in seconds of that file (set by "Match to lines"). */
  voiceRange?: { start: number; end: number };
}

/** Scene plan: neighbouring lines that share one place and one outfit, so their pictures stay consistent. */
export interface VisualScene {
  id: ID;
  title: string;
  place: string; // the setting, kept the same for every line in the scene
  outfit: string; // what the main character wears in this scene
  lineIds: ID[]; // in script order; every line belongs to exactly one scene
}

export interface StoryCastMember {
  name: string; // character in the user's script
  look: string; // how they appear in the footage, e.g. "old man in a grey coat"
}

export interface StoryCut {
  id: ID;
  title: string;
  /** "story": AI writes a story for the scenes. "script": AI picks a scene from the user's own footage per line.
   *  "stock": clips from the internet per line (Pixabay and/or YouTube, see `onlineSource`). */
  mode: "story" | "script" | "stock";
  /** Stock mode: where to look. "mixed" = Pixabay, then YouTube for lines the AI rates poor. */
  onlineSource: OnlineSource;
  script: string;
  /** Script mode: what footage to look for online (films, styles, links); used to plan YouTube/Archive searches. */
  footageNotes: string;
  cast: StoryCastMember[];
  lines: StoryCutLine[]; // script mode timeline (array order = edit order)
  sources: StoryCutSource[];
  style: string; // preset id or "custom"
  instructions: string; // extra story direction
  voice: { providerId: string; voice: string; speed: number };
  /** The creator's own recorded voiceover (an audio asset). Lines with a `voiceRange` use their part of it instead of a generated voice. */
  voiceoverId?: ID;
  filmVolume: number; // 0–1, original audio level under the voice
  /** Script mode with several videos: spread the picks evenly across them (instead of the best match wherever it is). */
  mix: boolean;
  segments: StoryCutSegment[]; // array order = edit order
  /** The edit direction the AI editor follows (music, sound effects, look, text). Saved with the production. */
  editPrompt: string;
  /** The recurring person in this production's AI pictures (a Character; their reference images keep the face). */
  characterId: ID | null;
  /** Scene plan for the pictures (empty until planned). */
  visualScenes: VisualScene[];
  outputAssetIds: ID[]; // rendered videos, newest last
  createdAt: string;
  updatedAt: string;
}

/** What a project is: wording only ("New video" / "New episode" / "New cut"). */
export type ProjectKind = "channel" | "series" | "film";

export interface Project {
  schemaVersion: number;
  id: ID;
  name: string;
  kind: ProjectKind;
  logline: string;
  style: string; // style bible
  revision: number; // incremented by the server on every save
  createdAt: string;
  updatedAt: string;
  scripts: Script[];
  scenes: Scene[]; // array order = scene order within each script
  shots: Shot[]; // array order = shot order within each scene
  characters: Character[];
  locations: Location[];
  assets: Asset[];
  activity: ActivityEntry[]; // newest first
  /** Generation jobs whose outputs were already added to `assets` (prevents re-import after deletion). */
  importedGenerationIds: ID[];
  storyCuts: StoryCut[];
}

export interface ProjectSummary {
  id: ID;
  name: string;
  kind: ProjectKind;
  logline: string;
  updatedAt: string;
  createdAt: string;
  counts: { productions: number; scripts: number; scenes: number; shots: number; characters: number; locations: number; assets: number };
}
