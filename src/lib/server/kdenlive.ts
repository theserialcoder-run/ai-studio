// Kdenlive export: a Story Cut's edit as a Kdenlive project (MLT XML), plus captions (.srt), and a way
// to open it in Kdenlive. Server-only.
//
// The file uses Kdenlive's last pre-sequence document format (docproperties.version 1.04, as written by
// Kdenlive 22.x and still used by Kdenlive's own test projects: the last tractor is the timeline).
// Current Kdenlive versions upgrade it on open. Don't mark the main tractor `kdenlive:projectTractor`:
// that belongs to the 1.1 format, and Kdenlive then loads an empty timeline. Tracks, bottom to top:
//   A1 film sound · A2 voice · optional music/SFX tracks · V1 clips · optional text/caption overlays.
// Each line also becomes a timeline guide with its narration, so you can find your way in Kdenlive.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { ProviderError } from "./ai/http";
import type { CameraMove, MotionStrength, TransitionStyle } from "../storyCut";

export const FPS = 30;

export interface KdenliveClip {
  file: string; // absolute path of the footage
  sourceDuration: number; // seconds (0 for photos)
  hasAudio: boolean;
  still: boolean;
  start: number; // seconds into the source
  duration: number; // seconds on the timeline
  voiceFile: string | null; // absolute path of the voice WAV
  voiceSeconds: number;
  label: string; // narration (guide text)
  tailStillFile?: string | null; // still frame to fill the slot if the footage ends early
  captions?: { file: string; duration: number }[];
  /** Transition into this clip (from the previous one); the export's default when absent. */
  transitionIn?: TransitionStyle;
  /** Camera move on this clip; with `motion: "auto"` an absent move is chosen in rotation. */
  move?: CameraMove;
  /** Strength of this clip's move; the export's `motionStrength` when absent. */
  moveStrength?: MotionStrength;
  /** "warm": a warm, slightly desaturated colour grade (used on stock footage). */
  /** "warm": the old stock look; "teal-orange": cinematic (teal shadows, warm highlights) via Kdenlive's Lift/Gamma/Gain. */
  grade?: "warm" | "teal-orange";
}

export interface KdenliveAudioCue {
  file: string;
  start: number;
  duration: number;
  volumeDb: number;
  fadeInSec: number;
  fadeOutSec: number;
  loop?: boolean;
  /** Seconds into the file where the cue starts (default 0). */
  fromSec?: number;
}

export interface KdenliveOverlayCue {
  file: string;
  start: number;
  duration: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  /** Pops in (88% → 104% → 100% over 5 frames), scaled around this point of the 1920×1080 frame (the caption's centre). */
  pop?: { x: number; y: number };
}

/** Transform keyframes (qtblend "rect") of a pop-in around (x, y): grows past full size, then settles. */
export function popRect(x: number, y: number, len: number): string {
  const at = (s: number) => `${Math.round(x * (1 - s))} ${Math.round(y * (1 - s))} ${Math.round(W * s)} ${Math.round(H * s)} 1`;
  const keys: [number, number][] = [[0, 0.88], [3, 1.04], [5, 1]];
  return keys.filter(([f]) => f < len).map(([f, s]) => `${f}=${at(s)}`).join(";");
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const frames = (sec: number) => Math.max(0, Math.round(sec * FPS));
const prop = (name: string, value: string | number) => `  <property name="${name}">${esc(String(value))}</property>`;
const VOICE_DELAY = 0.15; // the render starts each voice 150 ms into its clip
/** Length of a crossfade between two clips (0.4 s), centred on the cut. */
export const CROSSFADE_FRAMES = 12;
/** Wipes are slower than dissolves, or they read as a glitch (0.6 s). */
export const WIPE_FRAMES = 18;
const W = 1920, H = 1080;

/** Luma pattern per wipe (Kdenlive's lumas/HD folder) and whether it runs inverted. */
const WIPES: Partial<Record<TransitionStyle, { file: string; invert: boolean }>> = {
  "wipe-right": { file: "linear_x.pgm", invert: false },
  "wipe-left": { file: "linear_x.pgm", invert: true },
  "wipe-down": { file: "linear_y.pgm", invert: false },
  "wipe-up": { file: "linear_y.pgm", invert: true },
  "circle": { file: "radial.pgm", invert: false },
  "clock": { file: "clock.pgm", invert: false },
};
const mixFramesFor = (style: TransitionStyle) => style === "crossfade" ? CROSSFADE_FRAMES : WIPES[style] ? WIPE_FRAMES : 0;

/** How much bigger than the frame a moving clip gets (zoom end / pan size). */
const MOTION_SCALE: Record<MotionStrength, number> = { subtle: 0.06, medium: 0.12, strong: 0.2 };
/** Rotation used for `motion: "auto"`: varied, never the same move twice in a row. */
const AUTO_MOVES: CameraMove[] = ["zoom-in", "pan-right", "zoom-out", "pan-left", "zoom-in", "pan-up", "zoom-out", "pan-down"];

/** Keyframes of Kdenlive's Transform effect (qtblend "rect": x y w h opacity) for a move over `len` frames. */
export function moveRect(move: CameraMove, len: number, strength: MotionStrength): string | null {
  if (move === "none" || len < 2) return null;
  const s = MOTION_SCALE[strength];
  const bw = Math.round(W * (1 + s)), bh = Math.round(H * (1 + s));
  const cx = -Math.round((bw - W) / 2), cy = -Math.round((bh - H) / 2);
  const full = `0 0 ${W} ${H} 1`, big = `${cx} ${cy} ${bw} ${bh} 1`;
  const [from, to] =
    move === "zoom-in" ? [full, big]
      : move === "zoom-out" ? [big, full]
        // The view travels right = the enlarged picture slides left.
        : move === "pan-right" ? [`0 ${cy} ${bw} ${bh} 1`, `${W - bw} ${cy} ${bw} ${bh} 1`]
          : move === "pan-left" ? [`${W - bw} ${cy} ${bw} ${bh} 1`, `0 ${cy} ${bw} ${bh} 1`]
            : move === "pan-down" ? [`${cx} 0 ${bw} ${bh} 1`, `${cx} ${H - bh} ${bw} ${bh} 1`]
              : [`${cx} ${H - bh} ${bw} ${bh} 1`, `${cx} 0 ${bw} ${bh} 1`];
  return `0=${from};${len - 1}=${to}`;
}

function timelineLanes<T extends { start: number; duration: number }>(cues: T[]): T[][] {
  const lanes: T[][] = [];
  const laneEnds: number[] = [];
  for (const cue of [...cues].sort((a, b) => a.start - b.start)) {
    let lane = laneEnds.findIndex(end => end <= cue.start);
    if (lane < 0) lane = lanes.length;
    lanes[lane] ??= [];
    lanes[lane].push(cue);
    laneEnds[lane] = cue.start + cue.duration;
  }
  return lanes;
}

/** Builds the .kdenlive document. `root` is the folder relative paths would resolve against (we use absolute paths). */
export function buildKdenlive(clips: KdenliveClip[], opts: {
  title: string;
  filmVolume: number;
  root: string;
  musicCues?: KdenliveAudioCue[];
  soundEffects?: KdenliveAudioCue[];
  textCues?: KdenliveOverlayCue[];
  /** Default transition at every cut. */
  transition?: TransitionStyle;
  /** "auto" gives every clip without its own move a slow zoom or pan. */
  motion?: "auto" | "none";
  motionStrength?: MotionStrength;
  /** Folder of Kdenlive's HD luma patterns; without it wipes become dissolves. */
  lumaDir?: string | null;
  /** The name shown in Kdenlive's Project Bin for a file (default: its file name). */
  clipName?: (file: string) => string | undefined;
  /** A proxy Kdenlive made earlier for this file (its file hash + the proxy's path), so a rebuilt project keeps it. */
  proxyFor?: (file: string) => { hash: string; proxy: string } | undefined;
}): string {
  const uuid = `{${randomUUID()}}`;
  const out: string[] = [];
  const producers: string[] = [];
  const binEntries: string[] = [];
  const binIds = new Map<string, { id: number; uuid: string; base: string; len: number; file: string; hasAudio: boolean; still: boolean; loop: boolean; proxy?: { hash: string; proxy: string }; folder: number }>();
  // Kdenlive saves a proxied clip with the proxy as its resource and the original in kdenlive:originalurl
  // (rendering swaps the originals back in).
  const proxyProps = (file: string, proxy?: { hash: string; proxy: string }) => proxy
    ? [prop("resource", proxy.proxy), prop("kdenlive:proxy", proxy.proxy), prop("kdenlive:originalurl", file), prop("kdenlive:file_hash", proxy.hash)]
    : [prop("resource", file)];
  // Bin folders, so the clips are sorted by what they are (Kdenlive: kdenlive:folder.-1.<id> on the bin, folderid per clip).
  const FOLDERS = ["Footage", "Voice", "Music", "Sound effects", "Captions"] as const;
  type BinFolder = (typeof FOLDERS)[number];
  const folderId = (folder: BinFolder) => 2 + FOLDERS.indexOf(folder);
  let nextId = 2 + FOLDERS.length;

  // Bin clips: one per source file (footage) and one per voice line.
  const binClip = (file: string, seconds: number, kind: "av" | "audio" | "image", hasAudio: boolean, loop = false, folder: BinFolder = "Footage") => {
    const key = `${file}\u0000${kind}\u0000${loop}\u0000${frames(seconds)}`;
    const have = binIds.get(key);
    if (have) return have;
    const id = nextId++;
    const base = `clip${id}`;
    // Current Kdenlive links each timeline clip to its bin clip by this uuid (not by kdenlive:id).
    const clipUuid = `{${randomUUID()}}`;
    const len = kind === "image" ? Math.max(1, frames(seconds || 3600)) : Math.max(1, frames(seconds));
    const service = kind === "image" ? "qimage" : "avformat-novalidate";
    const name = opts.clipName?.(file) || (file.split("/").pop() ?? file);
    const proxy = kind === "av" ? opts.proxyFor?.(file) : undefined;
    producers.push([
      `<producer id="${base}" in="0" out="${len - 1}">`,
      prop("length", len), prop("eof", loop ? "loop" : "pause"), ...proxyProps(file, proxy), prop("mlt_service", service),
      ...(kind === "image" ? [prop("ttl", 25), prop("aspect_ratio", 1), prop("progressive", 1)] : [prop("seekable", 1)]),
      prop("kdenlive:clipname", name), prop("kdenlive:folderid", folderId(folder)), prop("kdenlive:id", id), prop("kdenlive:control_uuid", clipUuid),
      prop("kdenlive:clip_type", kind === "audio" ? 1 : kind === "image" ? 2 : hasAudio ? 0 : 2),
      `</producer>`,
    ].join("\n"));
    binEntries.push(`  <entry producer="${base}" in="0" out="${len - 1}"/>`);
    const rec = { id, uuid: clipUuid, base, len, file, hasAudio, still: kind === "image", loop, proxy, folder: folderId(folder) };
    binIds.set(key, rec);
    return rec;
  };

  // A timeline instance of a bin clip for one track (Kdenlive keeps separate producers per track).
  const instances = new Set<string>();
  const instance = (bin: ReturnType<typeof binClip>, track: "v" | "a" | "voice") => {
    const id = `${bin.base}_${track}`;
    if (!instances.has(id)) {
      instances.add(id);
      producers.push([
        `<producer id="${id}" in="0" out="${bin.len - 1}">`,
        prop("length", bin.len), prop("eof", bin.loop ? "loop" : "pause"), ...proxyProps(bin.file, bin.proxy), prop("mlt_service", bin.still ? "qimage" : "avformat-novalidate"),
        ...(bin.still ? [prop("ttl", 25), prop("aspect_ratio", 1)] : [prop("seekable", 1)]),
        prop("kdenlive:clip_type", bin.still ? 2 : 0), prop("kdenlive:folderid", bin.folder), prop("kdenlive:id", bin.id), prop("kdenlive:control_uuid", bin.uuid),
        // Kdenlive's per-track flags: a video-track instance gives no sound, an audio-track instance no picture.
        prop("set.test_audio", track === "v" ? 1 : 0), prop("set.test_image", track === "v" ? 0 : 1),
        `</producer>`,
      ].join("\n"));
    }
    return id;
  };

  // Lay the clips out in time.
  const video: string[] = [], film: string[] = [], voice: string[] = [], captions: string[] = [];
  let filmPos = 0, voicePos = 0, captionsPos = 0;
  let nextFilterId = 0;
  const fadeFrames = Math.max(1, Math.round(FPS * 0.15));
  const strength = opts.motionStrength ?? "subtle";
  const styleOf = (style: TransitionStyle | undefined): TransitionStyle => {
    const s = style ?? opts.transition ?? "cut";
    return WIPES[s] && !opts.lumaDir ? "crossfade" : s;
  };
  // Kdenlive's own "Fade in"/"Fade out" effects (brightness). A filter on a timeline clip spans source frames
  // (`from` = the source frame where the fade starts), and "-1" is its last frame. Overlays fade their alpha instead.
  const fadeFilter = (direction: "in" | "out", from: number, length: number, alpha = false) => {
    const ramp = direction === "in" ? "0=0;-1=1" : "0=1;-1=0";
    return [
      `   <filter id="filter_fade_${nextFilterId++}" in="${from}" out="${from + Math.max(1, length) - 1}">`,
      `    <property name="mlt_service">brightness</property>`,
      `    <property name="kdenlive_id">${direction === "in" ? "fade_from_black" : "fade_to_black"}</property>`,
      `    <property name="level">${alpha ? 1 : ramp}</property>`,
      `    <property name="alpha">${alpha ? ramp : 1}</property>`,
      `   </filter>`,
    ].join("\n");
  };
  const audioFadeFilter = (direction: "in" | "out", duration: number, fadeSeconds: number, inF = 0) => [
    `   <filter id="filter_audiofade_${nextFilterId++}" in="${inF}" out="${inF + Math.max(0, frames(duration) - 1)}">`,
    `    <property name="mlt_service">avfilter.afade</property>`,
    `    <property name="kdenlive_id">avfilter.afade</property>`,
    `    <property name="av.type">${direction}</property>`,
    `    <property name="av.start_time">${direction === "in" ? 0 : Math.max(0, duration - fadeSeconds).toFixed(3)}</property>`,
    `    <property name="av.duration">${fadeSeconds.toFixed(3)}</property>`,
    `    <property name="av.curve">qsin</property>`,
    `    <property name="position">filter</property>`,
    `   </filter>`,
  ].join("\n");
  // Kdenlive's Transform effect. Filters on a timeline clip span the clip's source range (in/out), and their
  // keyframes count from the clip's first frame.
  const transformFilter = (rect: string, inF: number, length: number) => [
    `   <filter id="filter_transform_${nextFilterId++}" in="${inF}" out="${inF + length - 1}">`,
    `    <property name="rotate_center">1</property>`,
    `    <property name="mlt_service">qtblend</property>`,
    `    <property name="kdenlive_id">qtblend</property>`,
    `    <property name="rect">${rect}</property>`,
    `    <property name="rotation">0</property>`,
    `    <property name="compositing">0</property>`,
    `    <property name="distort">0</property>`,
    `    <property name="kdenlive:collapsed">0</property>`,
    `   </filter>`,
  ].join("\n");
  // Kdenlive's avfilter colour effects; like every clip filter they span the clip's source frames.
  // (avfilter.colorbalance does nothing in MLT on YUV footage; colortemperature does, checked with melt.)
  // Lift can only add (min 0): a little blue/green in the shadows = teal; gain warms the highlights. Checked with melt.
  const tealOrange = (inF: number, length: number) => [
    `   <filter id="filter_grade_${nextFilterId++}" in="${inF}" out="${inF + length - 1}">`,
    `    <property name="mlt_service">lift_gamma_gain</property>`,
    `    <property name="kdenlive_id">lift_gamma_gain</property>`,
    ...Object.entries({ lift_r: 0, lift_g: 0.03, lift_b: 0.06, gamma_r: 1, gamma_g: 1, gamma_b: 1, gain_r: 1.1, gain_g: 1, gain_b: 0.86 })
      .map(([k, v]) => `    <property name="${k}">${v}</property>`),
    `   </filter>`,
    `   <filter id="filter_grade_${nextFilterId++}" in="${inF}" out="${inF + length - 1}">`,
    `    <property name="mlt_service">avfilter.eq</property>`,
    `    <property name="kdenlive_id">avfilter.eq</property>`,
    `    <property name="av.saturation">1.05</property>`,
    `    <property name="av.contrast">1.06</property>`,
    `   </filter>`,
  ].join("\n");
  const gradeFilters = (inF: number, length: number) => [
    `   <filter id="filter_grade_${nextFilterId++}" in="${inF}" out="${inF + length - 1}">`,
    `    <property name="mlt_service">avfilter.colortemperature</property>`,
    `    <property name="kdenlive_id">avfilter.colortemperature</property>`,
    `    <property name="av.temperature">5600</property>`,
    `    <property name="av.pl">0.5</property>`,
    `   </filter>`,
    `   <filter id="filter_grade_${nextFilterId++}" in="${inF}" out="${inF + length - 1}">`,
    `    <property name="mlt_service">avfilter.eq</property>`,
    `    <property name="kdenlive_id">avfilter.eq</property>`,
    `    <property name="av.saturation">0.88</property>`,
    `    <property name="av.contrast">0.96</property>`,
    `   </filter>`,
  ].join("\n");
  const videoEntry = (p: VideoPiece) => {
    const { bin, inF, len: length, fadeIn, fadeOut } = p;
    const rect = p.move ? moveRect(p.move, length, p.strength ?? strength) : null;
    const filters = [
      ...(p.grade === "warm" ? [gradeFilters(inF, length)] : p.grade === "teal-orange" ? [tealOrange(inF, length)] : []),
      ...(rect ? [transformFilter(rect, inF, length)] : []),
      ...(fadeIn ? [fadeFilter("in", inF, Math.min(fadeFrames, length))] : []),
      ...(fadeOut ? [fadeFilter("out", inF + Math.max(0, length - fadeFrames), Math.min(fadeFrames, length))] : []),
    ];
    return [
      `  <entry producer="${instance(bin, "v")}" in="${inF}" out="${inF + length - 1}">`,
      `   <property name="kdenlive:id">${bin.id}</property>`,
      ...filters,
      `  </entry>`,
    ].join("\n");
  };
  // Crossfades use Kdenlive's same-track mix (layout as in Kdenlive's tests/dataset/test-mix.kdenlive): the
  // incoming clip sits on the track's second playlist, starting half a crossfade before the cut, while the
  // previous clip runs half a crossfade past it; a luma transition inside the track blends the two. A clip
  // goes back to the first playlist when it isn't mixed. Cuts stay where they were, so voice timing is unchanged.
  // No crossfade where the footage can't run on (source end / frozen tail) or a clip is shorter than the mix.
  // Wipes are the same mix with a luma pattern. Dips to black are fades on both sides of the cut.
  interface VideoPiece { bin: ReturnType<typeof binClip>; inF: number; at: number; len: number; lane: 0 | 1; fadeIn: boolean; fadeOut: boolean; spare: number; move: CameraMove | null; strength?: MotionStrength; grade?: "warm" | "teal-orange" }
  const pieces: VideoPiece[] = [];
  const mixes: { at: number; len: number; reverse: boolean; style: TransitionStyle }[] = [];
  let autoMove = 0;
  const guides: { comment: string; pos: number; type: number }[] = [];
  let t = 0; // seconds
  for (const c of clips) {
    const slot = frames(t + c.duration) - frames(t);
    const at = frames(t);
    const bin = binClip(c.file, c.sourceDuration, c.still ? "image" : "av", c.hasAudio);
    const inF = c.still ? 0 : Math.min(frames(c.start), Math.max(0, bin.len - 1));
    const avail = c.still ? slot : Math.max(1, bin.len - inF); // the footage may end before the slot does
    const used = Math.min(slot, avail);
    // Video: laid out first, written per lane after the loop (crossfades move clips onto the second lane).
    const hasTail = !!c.tailStillFile && used < slot;
    const style = styleOf(c.transitionIn);
    const move = c.move ?? (opts.motion === "auto" ? AUTO_MOVES[autoMove++ % AUTO_MOVES.length] : null);
    const piece: VideoPiece = { bin, inF, at, len: used, lane: 0, fadeIn: style === "dip-to-black", fadeOut: false, spare: c.still ? Infinity : avail - used, move: move === "none" ? null : move, strength: c.moveStrength, grade: c.grade };
    const prev = pieces[pieces.length - 1];
    if (prev && style === "dip-to-black") prev.fadeOut = true;
    const mixFrames = mixFramesFor(style);
    const half = Math.floor(mixFrames / 2);
    if (half && prev && prev.at + prev.len === at && prev.spare >= half && (c.still || inF >= half)
      && used >= mixFrames && prev.len >= mixFrames) {
      prev.len += half;
      prev.spare -= half;
      piece.at -= half;
      if (!c.still) piece.inF -= half;
      piece.len += half;
      piece.lane = prev.lane === 0 ? 1 : 0;
      mixes.push({ at: piece.at, len: 2 * half, reverse: piece.lane === 0, style });
    }
    pieces.push(piece);
    if (hasTail) {
      const tail = binClip(c.tailStillFile!, 0, "image", false);
      pieces.push({ bin: tail, inF: 0, at: at + used, len: slot - used, lane: piece.lane, fadeIn: false, fadeOut: false, spare: 0, move: null });
    }
    // Film sound under it
    if (c.hasAudio && !c.still) {
      if (at > filmPos) film.push(`  <blank length="${at - filmPos}"/>`);
      film.push(`  <entry producer="${instance(bin, "a")}" in="${inF}" out="${inF + used - 1}">\n   <property name="kdenlive:id">${bin.id}</property>\n  </entry>`);
      filmPos = at + used;
    }
    // Voice line
    if (c.voiceFile && c.voiceSeconds > 0) {
      const vb = binClip(c.voiceFile, c.voiceSeconds, "audio", true, false, "Voice");
      const vAt = frames(t + VOICE_DELAY);
      if (vAt > voicePos) voice.push(`  <blank length="${vAt - voicePos}"/>`);
      const vLen = Math.min(vb.len, Math.max(1, slot - (vAt - at)));
      voice.push(`  <entry producer="${instance(vb, "voice")}" in="0" out="${vLen - 1}">\n   <property name="kdenlive:id">${vb.id}</property>\n  </entry>`);
      voicePos = vAt + vLen;
    }
    if (c.captions?.length) {
      const capAt = at + Math.min(frames(VOICE_DELAY), slot);
      if (capAt > captionsPos) captions.push(`  <blank length="${capAt - captionsPos}"/>`);
      captionsPos = Math.max(captionsPos, capAt);
      let remaining = Math.max(0, slot - (capAt - at));
      for (const caption of c.captions) {
        const length = Math.min(frames(caption.duration), remaining);
        if (length < 1) break;
        const image = binClip(caption.file, caption.duration, "image", false, false, "Captions");
        captions.push(`  <entry producer="${instance(image, "v")}" in="0" out="${length - 1}">\n   <property name="kdenlive:id">${image.id}</property>\n  </entry>`);
        captionsPos += length;
        remaining -= length;
      }
    }
    // Numbered by spoken line: a pause screen (no label) between lines does not shift the numbers.
    if (c.label.trim()) guides.push({ comment: `${guides.length + 1}. ${c.label.trim().slice(0, 80)}`, pos: at, type: 0 });
    t += c.duration;
  }
  const total = Math.max(1, frames(t));
  // The film ends with a fade to black, unless the edit is all hard cuts.
  if (pieces.length && styleOf(undefined) !== "cut") pieces[pieces.length - 1].fadeOut = true;
  const videoB: string[] = [];
  for (const lane of [0, 1] as const) {
    const target = lane === 0 ? video : videoB;
    let pos = 0;
    for (const p of pieces.filter(piece => piece.lane === lane).sort((a, b) => a.at - b.at)) {
      if (p.at > pos) target.push(`  <blank length="${p.at - pos}"/>`);
      target.push(videoEntry(p));
      pos = p.at + p.len;
    }
  }
  const crossfades = mixes.map((m, n) => {
    const wipe = WIPES[m.style];
    return [
      `  <transition id="transition_mix_${n}" in="${m.at}" out="${m.at + m.len - 1}">`,
      prop("a_track", 0), prop("b_track", 1), prop("factory", "loader"),
      wipe && opts.lumaDir ? prop("resource", `${opts.lumaDir.replace(/\/$/, "")}/${wipe.file}`) : `  <property name="resource"/>`,
      prop("mlt_service", "luma"), prop("kdenlive_id", wipe ? "wipe" : "luma"), prop("kdenlive:mixcut", Math.floor(m.len / 2)),
      prop("reverse", m.reverse ? 1 : 0), prop("softness", wipe ? 0.2 : 0), prop("alpha_over", 1),
      // With the incoming clip on the first playlist (reverse), the pattern runs backwards: invert keeps the direction.
      prop("invert", wipe && wipe.invert !== m.reverse ? 1 : 0),
      `  </transition>`,
    ].join("\n");
  }).join("\n");
  if (captionsPos > 0 && total > captionsPos) captions.push(`  <blank length="${total - captionsPos}"/>`);
  const musicLanes = timelineLanes((opts.musicCues ?? []).filter(c => c.duration > 0 && c.start < total / FPS));
  const effectLanes = timelineLanes((opts.soundEffects ?? []).filter(c => c.duration > 0 && c.start < total / FPS));
  const textLanes = timelineLanes((opts.textCues ?? []).filter(c => c.duration > 0 && c.start < total / FPS));
  const audioPlaylist = (cues: KdenliveAudioCue[], folder: BinFolder) => {
    const entries: string[] = [];
    let pos = 0;
    for (const cue of cues) {
      const start = Math.max(0, frames(cue.start));
      const length = Math.max(1, Math.min(total - start, frames(cue.duration)));
      if (start > pos) entries.push(`  <blank length="${start - pos}"/>`);
      // A cue can start part-way into its file; filters then span the same source frames as the clip.
      const inF = Math.max(0, frames(cue.fromSec ?? 0));
      const bin = binClip(cue.file, (cue.fromSec ?? 0) + cue.duration, "audio", true, cue.loop === true, folder);
      const fadeIn = Math.min(cue.fadeInSec, cue.duration);
      const fadeOut = Math.min(cue.fadeOutSec, cue.duration);
      const filters = [
        `   <filter id="filter_audiolevel_${nextFilterId++}" in="${inF}" out="${inF + Math.max(0, length - 1)}">`,
        `    <property name="window">75</property>`,
        `    <property name="mlt_service">volume</property>`,
        `    <property name="kdenlive_id">volume</property>`,
        `    <property name="level">${cue.volumeDb}</property>`,
        `   </filter>`,
        ...(fadeIn > 0 ? [audioFadeFilter("in", cue.duration, fadeIn, inF)] : []),
        ...(fadeOut > 0 ? [audioFadeFilter("out", cue.duration, fadeOut, inF)] : []),
      ];
      entries.push([
        `  <entry producer="${instance(bin, "a")}" in="${inF}" out="${inF + length - 1}">`,
        `   <property name="kdenlive:id">${bin.id}</property>`,
        ...filters,
        `  </entry>`,
      ].join("\n"));
      pos = start + length;
    }
    if (pos < total) entries.push(`  <blank length="${total - pos}"/>`);
    return entries;
  };
  const overlayPlaylist = (cues: KdenliveOverlayCue[]) => {
    const entries: string[] = [];
    let pos = 0;
    for (const cue of cues) {
      const start = Math.max(0, frames(cue.start));
      const length = Math.max(1, Math.min(total - start, frames(cue.duration)));
      if (start > pos) entries.push(`  <blank length="${start - pos}"/>`);
      const bin = binClip(cue.file, cue.duration, "image", false, false, "Captions");
      const fadeIn = Math.min(frames(cue.fadeInSec ?? 0), length);
      const fadeOut = Math.min(frames(cue.fadeOutSec ?? 0), length);
      const filters = [
        ...(cue.pop && length > 5 ? [transformFilter(popRect(cue.pop.x, cue.pop.y, length), 0, length)] : []),
        ...(fadeIn ? [fadeFilter("in", 0, fadeIn, true)] : []),
        ...(fadeOut ? [fadeFilter("out", length - fadeOut, fadeOut, true)] : []),
      ];
      entries.push([
        `  <entry producer="${instance(bin, "v")}" in="0" out="${length - 1}">`,
        `   <property name="kdenlive:id">${bin.id}</property>`,
        ...filters,
        `  </entry>`,
      ].join("\n"));
      pos = start + length;
    }
    if (pos < total) entries.push(`  <blank length="${total - pos}"/>`);
    return entries;
  };
  const musicEntries = musicLanes.map(lane => audioPlaylist(lane, "Music"));
  const effectEntries = effectLanes.map(lane => audioPlaylist(lane, "Sound effects"));
  const textEntries = textLanes.map(overlayPlaylist);

  const playlist = (id: string, entries: string[], audio: boolean) =>
    [`<playlist id="${id}">`, ...(audio ? [prop("kdenlive:audio_track", 1)] : []), ...entries, `</playlist>`].join("\n");
  const trackTractor = (id: string, main: string, empty: string, audio: boolean, name: string, extra = "") => [
    `<tractor id="${id}" in="0" out="${total - 1}">`,
    ...(audio ? [prop("kdenlive:audio_track", 1)] : []),
    prop("kdenlive:track_name", name), prop("kdenlive:trackheight", 69), prop("kdenlive:timeline_active", 1), prop("kdenlive:collapsed", 0),
    `  <track producer="${main}"${audio ? ` hide="video"` : ` hide="audio"`}/>`,
    `  <track producer="${empty}"${audio ? ` hide="video"` : ` hide="audio"`}/>`,
    extra,
    `</tractor>`,
  ].filter(Boolean).join("\n");

  const volumeFilter = (id: string, value: number) => {
    const level = value <= 0.001 ? -60 : Math.round(20 * Math.log10(value) * 10) / 10;
    return [
    `  <filter id="${id}">`,
    `   <property name="window">75</property>`, `   <property name="max_gain">20dB</property>`,
    `   <property name="mlt_service">volume</property>`, `   <property name="kdenlive_id">volume</property>`,
    `   <property name="level">${level}</property>`,
    `  </filter>`,
  ].join("\n");
  };
  const filmVolumeFilter = volumeFilter("filter_filmvolume", opts.filmVolume);

  out.push(`<?xml version='1.0' encoding='utf-8'?>`);
  out.push(`<mlt LC_NUMERIC="C" producer="main_bin" version="7.43.0" root="${esc(opts.root)}" title="${esc(opts.title)}">`);
  out.push(`<profile description="HD 1080p 30 fps" width="1920" height="1080" progressive="1" sample_aspect_num="1" sample_aspect_den="1" display_aspect_num="16" display_aspect_den="9" frame_rate_num="${FPS}" frame_rate_den="1" colorspace="709"/>`);
  out.push(...producers);
  out.push([
    `<playlist id="main_bin">`,
    prop("kdenlive:docproperties.version", "1.04"),
    prop("kdenlive:docproperties.kdenliveversion", "22.08.0"),
    prop("kdenlive:docproperties.audioTarget", 1),
    prop("kdenlive:docproperties.videoTarget", 3 + musicLanes.length + effectLanes.length),
    prop("kdenlive:docproperties.activeTrack", 3 + musicLanes.length + effectLanes.length),
    prop("kdenlive:docproperties.uuid", uuid),
    prop("kdenlive:docproperties.profile", "atsc_1080p_30"),
    prop("kdenlive:docproperties.audioChannels", 2),
    prop("kdenlive:docproperties.guides", JSON.stringify(guides)),
    prop("kdenlive:docproperties.projectfolder", opts.root),
    prop("kdenlive:docproperties.storagefolder", opts.root),
    // Proxy clips on: Kdenlive edits with small 640 px copies of big videos (made in the background) and renders from
    // the originals. Parameters = Kdenlive's own default "x264" proxy profile (share/kdenlive/encodingprofiles.rc).
    prop("kdenlive:docproperties.enableproxy", 1),
    prop("kdenlive:docproperties.generateproxy", 1),
    prop("kdenlive:docproperties.proxyminsize", 1000),
    prop("kdenlive:docproperties.proxyparams", "-vf scale=640:-2 -fps_mode cfr -c:v libx264 -g 1 -bf 0 -vb 0 -crf 20 -preset veryfast -c:a aac -ab 128k"),
    prop("kdenlive:docproperties.proxyextension", "mov"),
    prop("kdenlive:docproperties.generateimageproxy", 0),
    prop("xml_retain", 1),
    ...FOLDERS.map(folder => prop(`kdenlive:folder.-1.${folderId(folder)}`, folder)),
    ...binEntries,
    `</playlist>`,
  ].join("\n"));
  out.push([
    `<producer id="black_track" in="0" out="${total - 1}">`,
    prop("length", 2147483647), prop("eof", "continue"), prop("resource", "black"), prop("aspect_ratio", 1),
    prop("mlt_service", "color"), prop("mlt_image_format", "rgba"), prop("set.test_audio", 0),
    `</producer>`,
  ].join("\n"));
  out.push(playlist("playlist_film", film, true), playlist("playlist_film_b", [], true));
  out.push(playlist("playlist_voice", voice, true), playlist("playlist_voice_b", [], true));
  musicEntries.forEach((entries, i) => {
    out.push(playlist(`playlist_music_${i}`, entries, true), playlist(`playlist_music_${i}_b`, [], true));
  });
  effectEntries.forEach((entries, i) => {
    out.push(playlist(`playlist_sfx_${i}`, entries, true), playlist(`playlist_sfx_${i}_b`, [], true));
  });
  out.push(playlist("playlist_video", video, false), playlist("playlist_video_b", videoB, false));
  if (captions.length) out.push(playlist("playlist_captions", captions, false), playlist("playlist_captions_b", [], false));
  textEntries.forEach((entries, i) => {
    out.push(playlist(`playlist_text_${i}`, entries, false), playlist(`playlist_text_${i}_b`, [], false));
  });
  out.push(trackTractor("tractor_film", "playlist_film", "playlist_film_b", true, "Film sound", filmVolumeFilter));
  out.push(trackTractor("tractor_voice", "playlist_voice", "playlist_voice_b", true, "Voice"));
  musicLanes.forEach((_, i) => out.push(trackTractor(`tractor_music_${i}`, `playlist_music_${i}`, `playlist_music_${i}_b`, true, `Background music${musicLanes.length > 1 ? ` ${i + 1}` : ""}`)));
  effectLanes.forEach((_, i) => out.push(trackTractor(`tractor_sfx_${i}`, `playlist_sfx_${i}`, `playlist_sfx_${i}_b`, true, `Sound effects${effectLanes.length > 1 ? ` ${i + 1}` : ""}`)));
  const videoTrack = 3 + musicLanes.length + effectLanes.length;
  const captionTrack = videoTrack + 1;
  const textTrack = captionTrack + (captions.length ? 1 : 0);
  out.push(trackTractor("tractor_video", "playlist_video", "playlist_video_b", false, "Video", crossfades));
  if (captions.length) out.push(trackTractor("tractor_captions", "playlist_captions", "playlist_captions_b", false, "Karaoke captions"));
  textLanes.forEach((_, i) => out.push(trackTractor(`tractor_text_${i}`, `playlist_text_${i}`, `playlist_text_${i}_b`, false, `Text cues${textLanes.length > 1 ? ` ${i + 1}` : ""}`)));
  // Main timeline (the last tractor): black background, then tracks; internal mix (audio) and cairoblend (video) compositions like Kdenlive adds.
  const mix = (n: number, b: number) => [
    `  <transition id="transition_mix${n}">`,
    `   <property name="a_track">0</property>`, `   <property name="b_track">${b}</property>`,
    `   <property name="mlt_service">mix</property>`, `   <property name="kdenlive_id">mix</property>`,
    `   <property name="internal_added">237</property>`, `   <property name="always_active">1</property>`, `   <property name="accepts_blanks">1</property>`, `   <property name="sum">1</property>`,
    `  </transition>`,
  ].join("\n");
  out.push([
    `<tractor id="tractor_timeline" in="0" out="${total - 1}">`,
    `  <track producer="black_track"/>`,
    `  <track producer="tractor_film"/>`,
    `  <track producer="tractor_voice"/>`,
    ...musicLanes.map((_, i) => `  <track producer="tractor_music_${i}"/>`),
    ...effectLanes.map((_, i) => `  <track producer="tractor_sfx_${i}"/>`),
    `  <track producer="tractor_video"/>`,
    ...(captions.length ? [`  <track producer="tractor_captions"/>`] : []),
    ...textLanes.map((_, i) => `  <track producer="tractor_text_${i}"/>`),
    mix(1, 1), mix(2, 2),
    ...musicLanes.map((_, i) => mix(i + 3, i + 3)),
    ...effectLanes.map((_, i) => mix(i + 3 + musicLanes.length, i + 3 + musicLanes.length)),
    [
      `  <transition id="transition_video">`,
      `   <property name="a_track">0</property>`, `   <property name="b_track">${videoTrack}</property>`,
      `   <property name="version">0.1</property>`,
      `   <property name="mlt_service">frei0r.cairoblend</property>`, `   <property name="kdenlive_id">frei0r.cairoblend</property>`,
      `   <property name="internal_added">237</property>`, `   <property name="always_active">1</property>`,
      `  </transition>`,
    ].join("\n"),
    ...(captions.length ? [[
      `  <transition id="transition_captions">`,
      `   <property name="a_track">0</property>`, `   <property name="b_track">${captionTrack}</property>`,
      `   <property name="version">0.1</property>`,
      `   <property name="mlt_service">frei0r.cairoblend</property>`, `   <property name="kdenlive_id">frei0r.cairoblend</property>`,
      `   <property name="internal_added">237</property>`, `   <property name="always_active">1</property>`,
      `  </transition>`,
    ].join("\n")] : []),
    ...textLanes.map((_, i) => [
      `  <transition id="transition_text_${i}">`,
      `   <property name="a_track">0</property>`,
      `   <property name="b_track">${textTrack + i}</property>`,
      `   <property name="version">0.1</property>`,
      `   <property name="mlt_service">frei0r.cairoblend</property>`,
      `   <property name="kdenlive_id">frei0r.cairoblend</property>`,
      `   <property name="internal_added">237</property>`,
      `   <property name="always_active">1</property>`,
      `  </transition>`,
    ].join("\n")),
    `</tractor>`,
  ].join("\n"));
  out.push(`</mlt>`);
  return out.join("\n") + "\n";
}

/** Captions for each voice line (SubRip). */
export function buildSrt(clips: KdenliveClip[]): string {
  const ts = (s: number) => {
    const ms = Math.max(0, Math.round(s * 1000));
    const h = Math.floor(ms / 3_600_000), m = Math.floor(ms / 60_000) % 60, sec = Math.floor(ms / 1000) % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
  };
  const out: string[] = [];
  let t = 0, n = 0;
  for (const c of clips) {
    if (c.label.trim() && c.voiceSeconds > 0) {
      n++;
      out.push(`${n}\n${ts(t + VOICE_DELAY)} --> ${ts(t + VOICE_DELAY + c.voiceSeconds)}\n${c.label.trim()}\n`);
    }
    t += c.duration;
  }
  return out.join("\n");
}

/* --------------------------------------------------------------- open in Kdenlive */

function runQuiet(cmd: string, args: string[], timeoutMs: number): Promise<number> {
  return new Promise(resolve => {
    try {
      const c = spawn(cmd, args, { stdio: "ignore" });
      const t = setTimeout(() => { c.kill("SIGKILL"); resolve(-1); }, timeoutMs);
      c.on("error", () => { clearTimeout(t); resolve(-1); });
      c.on("close", code => { clearTimeout(t); resolve(code ?? -1); });
    } catch {
      resolve(-1);
    }
  });
}

let launcher: { cmd: string; args: string[] } | null = null; // only a found launcher is cached

/** How to start Kdenlive: KDENLIVE_CMD, a normal install, or the Flatpak. null = not installed. */
export async function kdenliveLauncher(): Promise<{ cmd: string; args: string[] } | null> {
  if (launcher) return launcher;
  const env = (process.env.KDENLIVE_CMD || "").trim();
  if (env) launcher = { cmd: env, args: [] };
  else if (await runQuiet("kdenlive", ["--version"], 20_000) === 0) launcher = { cmd: "kdenlive", args: [] };
  else if (await runQuiet("flatpak", ["info", "org.kde.kdenlive"], 20_000) === 0) launcher = { cmd: "flatpak", args: ["run", "org.kde.kdenlive"] };
  return launcher;
}

/**
 * Where Kdenlive's HD wipe patterns are, as Kdenlive itself sees the path: inside the Flatpak sandbox they're
 * under /app; a normal install has them under /usr(/local)/share. null = unknown (wipes become dissolves).
 */
export async function kdenliveLumaDir(): Promise<string | null> {
  const l = await kdenliveLauncher();
  if (!l) return null;
  if (l.cmd === "flatpak") return "/app/share/kdenlive/lumas/HD";
  for (const dir of ["/usr/share/kdenlive/lumas/HD", "/usr/local/share/kdenlive/lumas/HD"]) {
    if (existsSync(`${dir}/linear_x.pgm`)) return dir;
  }
  return null;
}

/** Starts Kdenlive with the project (detached: closing Wonderboy doesn't close Kdenlive). */
export async function openInKdenlive(file: string): Promise<void> {
  if (!existsSync(file)) throw new ProviderError("The Kdenlive project file is gone. Export it again.", 404);
  const l = await kdenliveLauncher();
  if (!l) throw new ProviderError("Kdenlive isn't installed. Install it from your software centre (Flatpak) or with: sudo apt install kdenlive", 400);
  try {
    const child = spawn(l.cmd, [...l.args, file], { stdio: "ignore", detached: true });
    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        child.off("error", onError);
        resolve();
      };
      const onError = (error: Error) => {
        child.off("spawn", onSpawn);
        reject(error);
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
    child.unref();
  } catch (e) {
    throw new ProviderError(`Kdenlive could not be started: ${e instanceof Error ? e.message : String(e)}`, 500);
  }
}
