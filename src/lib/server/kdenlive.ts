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
}

export interface KdenliveAudioCue {
  file: string;
  start: number;
  duration: number;
  volumeDb: number;
  fadeInSec: number;
  fadeOutSec: number;
  loop?: boolean;
}

export interface KdenliveOverlayCue {
  file: string;
  start: number;
  duration: number;
  fadeInSec?: number;
  fadeOutSec?: number;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const frames = (sec: number) => Math.max(0, Math.round(sec * FPS));
const prop = (name: string, value: string | number) => `  <property name="${name}">${esc(String(value))}</property>`;
const VOICE_DELAY = 0.15; // the render starts each voice 150 ms into its clip
/** Length of a crossfade between two clips (0.4 s), centred on the cut. */
export const CROSSFADE_FRAMES = 12;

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
  transition?: "cut" | "dip-to-black" | "crossfade";
}): string {
  const uuid = `{${randomUUID()}}`;
  const out: string[] = [];
  const producers: string[] = [];
  const binEntries: string[] = [];
  const binIds = new Map<string, { id: number; uuid: string; base: string; len: number; file: string; hasAudio: boolean; still: boolean; loop: boolean }>();
  let nextId = 2;

  // Bin clips: one per source file (footage) and one per voice line.
  const binClip = (file: string, seconds: number, kind: "av" | "audio" | "image", hasAudio: boolean, loop = false) => {
    const key = `${file}\u0000${kind}\u0000${loop}\u0000${frames(seconds)}`;
    const have = binIds.get(key);
    if (have) return have;
    const id = nextId++;
    const base = `clip${id}`;
    // Current Kdenlive links each timeline clip to its bin clip by this uuid (not by kdenlive:id).
    const clipUuid = `{${randomUUID()}}`;
    const len = kind === "image" ? Math.max(1, frames(seconds || 3600)) : Math.max(1, frames(seconds));
    const service = kind === "image" ? "qimage" : "avformat-novalidate";
    const name = file.split("/").pop() ?? file;
    producers.push([
      `<producer id="${base}" in="0" out="${len - 1}">`,
      prop("length", len), prop("eof", loop ? "loop" : "pause"), prop("resource", file), prop("mlt_service", service),
      ...(kind === "image" ? [prop("ttl", 25), prop("aspect_ratio", 1), prop("progressive", 1)] : [prop("seekable", 1)]),
      prop("kdenlive:clipname", name), prop("kdenlive:folderid", -1), prop("kdenlive:id", id), prop("kdenlive:control_uuid", clipUuid),
      prop("kdenlive:clip_type", kind === "audio" ? 1 : kind === "image" ? 2 : hasAudio ? 0 : 2),
      `</producer>`,
    ].join("\n"));
    binEntries.push(`  <entry producer="${base}" in="0" out="${len - 1}"/>`);
    const rec = { id, uuid: clipUuid, base, len, file, hasAudio, still: kind === "image", loop };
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
        prop("length", bin.len), prop("eof", bin.loop ? "loop" : "pause"), prop("resource", bin.file), prop("mlt_service", bin.still ? "qimage" : "avformat-novalidate"),
        ...(bin.still ? [prop("ttl", 25), prop("aspect_ratio", 1)] : [prop("seekable", 1)]),
        prop("kdenlive:clip_type", bin.still ? 2 : 0), prop("kdenlive:folderid", -1), prop("kdenlive:id", bin.id), prop("kdenlive:control_uuid", bin.uuid),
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
  const fadeFrames = opts.transition === "dip-to-black" ? Math.max(1, Math.round(FPS * 0.15)) : 0;
  const fadeFilter = (direction: "in" | "out", start: number, length: number, alpha = false) => [
    `   <filter id="filter_fade_${nextFilterId++}" in="0" out="${Math.max(0, length - 1)}">`,
    `    <property name="mlt_service">avfilter.fade</property>`,
    `    <property name="kdenlive_id">avfilter.fade</property>`,
    `    <property name="av.type">${direction}</property>`,
    `    <property name="av.start_frame">${start}</property>`,
    `    <property name="av.nb_frames">${length}</property>`,
    `    <property name="av.color">black</property>`,
    ...(alpha ? [`    <property name="av.alpha">1</property>`] : []),
    `    <property name="position">filter</property>`,
    `   </filter>`,
  ].join("\n");
  const audioFadeFilter = (direction: "in" | "out", duration: number, fadeSeconds: number) => [
    `   <filter id="filter_audiofade_${nextFilterId++}" in="0" out="${Math.max(0, frames(duration) - 1)}">`,
    `    <property name="mlt_service">avfilter.afade</property>`,
    `    <property name="kdenlive_id">avfilter.afade</property>`,
    `    <property name="av.type">${direction}</property>`,
    `    <property name="av.start_time">${direction === "in" ? 0 : Math.max(0, duration - fadeSeconds).toFixed(3)}</property>`,
    `    <property name="av.duration">${fadeSeconds.toFixed(3)}</property>`,
    `    <property name="av.curve">qsin</property>`,
    `    <property name="position">filter</property>`,
    `   </filter>`,
  ].join("\n");
  const videoEntry = (bin: ReturnType<typeof binClip>, inF: number, length: number, fadeIn: boolean, fadeOut: boolean) => {
    const fades = [
      ...(fadeIn && fadeFrames ? [fadeFilter("in", 0, Math.min(fadeFrames, length))] : []),
      ...(fadeOut && fadeFrames ? [fadeFilter("out", Math.max(0, length - fadeFrames), Math.min(fadeFrames, length))] : []),
    ];
    return [
      `  <entry producer="${instance(bin, "v")}" in="${inF}" out="${inF + length - 1}">`,
      `   <property name="kdenlive:id">${bin.id}</property>`,
      ...fades,
      `  </entry>`,
    ].join("\n");
  };
  // Crossfades use Kdenlive's same-track mix (layout as in Kdenlive's tests/dataset/test-mix.kdenlive): the
  // incoming clip sits on the track's second playlist, starting half a crossfade before the cut, while the
  // previous clip runs half a crossfade past it; a luma transition inside the track blends the two. A clip
  // goes back to the first playlist when it isn't mixed. Cuts stay where they were, so voice timing is unchanged.
  // No crossfade where the footage can't run on (source end / frozen tail) or a clip is shorter than the mix.
  interface VideoPiece { bin: ReturnType<typeof binClip>; inF: number; at: number; len: number; lane: 0 | 1; fadeIn: boolean; fadeOut: boolean; spare: number }
  const pieces: VideoPiece[] = [];
  const mixes: { at: number; len: number; reverse: boolean }[] = [];
  const mixFrames = opts.transition === "crossfade" ? CROSSFADE_FRAMES : 0;
  const half = Math.floor(mixFrames / 2);
  const guides: { comment: string; pos: number; type: number }[] = [];
  let t = 0; // seconds
  for (const [i, c] of clips.entries()) {
    const slot = frames(t + c.duration) - frames(t);
    const at = frames(t);
    const bin = binClip(c.file, c.sourceDuration, c.still ? "image" : "av", c.hasAudio);
    const inF = c.still ? 0 : Math.min(frames(c.start), Math.max(0, bin.len - 1));
    const avail = c.still ? slot : Math.max(1, bin.len - inF); // the footage may end before the slot does
    const used = Math.min(slot, avail);
    // Video: laid out first, written per lane after the loop (crossfades move clips onto the second lane).
    const hasTail = !!c.tailStillFile && used < slot;
    const piece: VideoPiece = { bin, inF, at, len: used, lane: 0, fadeIn: true, fadeOut: !hasTail, spare: c.still ? Infinity : avail - used };
    const prev = pieces[pieces.length - 1];
    if (half && prev && prev.at + prev.len === at && prev.spare >= half && (c.still || inF >= half)
      && used >= mixFrames && prev.len >= mixFrames) {
      prev.len += half;
      prev.spare -= half;
      piece.at -= half;
      if (!c.still) piece.inF -= half;
      piece.len += half;
      piece.lane = prev.lane === 0 ? 1 : 0;
      mixes.push({ at: piece.at, len: 2 * half, reverse: piece.lane === 0 });
    }
    pieces.push(piece);
    if (hasTail) {
      const tail = binClip(c.tailStillFile!, 0, "image", false);
      pieces.push({ bin: tail, inF: 0, at: at + used, len: slot - used, lane: piece.lane, fadeIn: false, fadeOut: true, spare: 0 });
    }
    // Film sound under it
    if (c.hasAudio && !c.still) {
      if (at > filmPos) film.push(`  <blank length="${at - filmPos}"/>`);
      film.push(`  <entry producer="${instance(bin, "a")}" in="${inF}" out="${inF + used - 1}">\n   <property name="kdenlive:id">${bin.id}</property>\n  </entry>`);
      filmPos = at + used;
    }
    // Voice line
    if (c.voiceFile && c.voiceSeconds > 0) {
      const vb = binClip(c.voiceFile, c.voiceSeconds, "audio", true);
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
        const image = binClip(caption.file, caption.duration, "image", false);
        captions.push(`  <entry producer="${instance(image, "v")}" in="0" out="${length - 1}">\n   <property name="kdenlive:id">${image.id}</property>\n  </entry>`);
        captionsPos += length;
        remaining -= length;
      }
    }
    if (c.label.trim()) guides.push({ comment: `${i + 1}. ${c.label.trim().slice(0, 80)}`, pos: at, type: 0 });
    t += c.duration;
  }
  const total = Math.max(1, frames(t));
  const videoB: string[] = [];
  for (const lane of [0, 1] as const) {
    const target = lane === 0 ? video : videoB;
    let pos = 0;
    for (const p of pieces.filter(piece => piece.lane === lane).sort((a, b) => a.at - b.at)) {
      if (p.at > pos) target.push(`  <blank length="${p.at - pos}"/>`);
      target.push(videoEntry(p.bin, p.inF, p.len, p.fadeIn, p.fadeOut));
      pos = p.at + p.len;
    }
  }
  const crossfades = mixes.map((m, n) => [
    `  <transition id="transition_crossfade_${n}" in="${m.at}" out="${m.at + m.len - 1}">`,
    prop("a_track", 0), prop("b_track", 1), prop("factory", "loader"), `  <property name="resource"/>`,
    prop("mlt_service", "luma"), prop("kdenlive_id", "luma"), prop("kdenlive:mixcut", Math.floor(m.len / 2)),
    prop("reverse", m.reverse ? 1 : 0), prop("softness", 0), prop("alpha_over", 1), prop("invert", 0),
    `  </transition>`,
  ].join("\n")).join("\n");
  if (captionsPos > 0 && total > captionsPos) captions.push(`  <blank length="${total - captionsPos}"/>`);
  const musicLanes = timelineLanes((opts.musicCues ?? []).filter(c => c.duration > 0 && c.start < total / FPS));
  const effectLanes = timelineLanes((opts.soundEffects ?? []).filter(c => c.duration > 0 && c.start < total / FPS));
  const textLanes = timelineLanes((opts.textCues ?? []).filter(c => c.duration > 0 && c.start < total / FPS));
  const audioPlaylist = (cues: KdenliveAudioCue[]) => {
    const entries: string[] = [];
    let pos = 0;
    for (const cue of cues) {
      const start = Math.max(0, frames(cue.start));
      const length = Math.max(1, Math.min(total - start, frames(cue.duration)));
      if (start > pos) entries.push(`  <blank length="${start - pos}"/>`);
      const bin = binClip(cue.file, cue.duration, "audio", true, cue.loop === true);
      const fadeIn = Math.min(cue.fadeInSec, cue.duration);
      const fadeOut = Math.min(cue.fadeOutSec, cue.duration);
      const filters = [
        `   <filter id="filter_audiolevel_${nextFilterId++}" in="0" out="${Math.max(0, length - 1)}">`,
        `    <property name="window">75</property>`,
        `    <property name="mlt_service">volume</property>`,
        `    <property name="kdenlive_id">volume</property>`,
        `    <property name="level">${cue.volumeDb}</property>`,
        `   </filter>`,
        ...(fadeIn > 0 ? [audioFadeFilter("in", cue.duration, fadeIn)] : []),
        ...(fadeOut > 0 ? [audioFadeFilter("out", cue.duration, fadeOut)] : []),
      ];
      entries.push([
        `  <entry producer="${instance(bin, "a")}" in="0" out="${length - 1}">`,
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
      const bin = binClip(cue.file, cue.duration, "image", false);
      const fadeIn = Math.min(frames(cue.fadeInSec ?? 0), length);
      const fadeOut = Math.min(frames(cue.fadeOutSec ?? 0), length);
      const filters = [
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
  const musicEntries = musicLanes.map(audioPlaylist);
  const effectEntries = effectLanes.map(audioPlaylist);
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
    prop("xml_retain", 1),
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
