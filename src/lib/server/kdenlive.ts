// Kdenlive export: a Story Cut's edit as a Kdenlive project (MLT XML), plus captions (.srt), and a way
// to open it in Kdenlive. Server-only.
//
// The file uses Kdenlive's last pre-sequence document format (docproperties.version 1.04, as written by
// Kdenlive 22.x and still used by Kdenlive's own test projects: the last tractor is the timeline).
// Current Kdenlive versions upgrade it on open. Don't mark the main tractor `kdenlive:projectTractor`:
// that belongs to the 1.1 format, and Kdenlive then loads an empty timeline. Tracks, bottom to top:
//   A1 film sound (track volume effect = the cut's film volume) · A2 voice lines · V1 the clips.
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
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const frames = (sec: number) => Math.max(0, Math.round(sec * FPS));
const prop = (name: string, value: string | number) => `  <property name="${name}">${esc(String(value))}</property>`;
const VOICE_DELAY = 0.15; // the render starts each voice 150 ms into its clip

/** Builds the .kdenlive document. `root` is the folder relative paths would resolve against (we use absolute paths). */
export function buildKdenlive(clips: KdenliveClip[], opts: { title: string; filmVolume: number; root: string }): string {
  const uuid = `{${randomUUID()}}`;
  const out: string[] = [];
  const producers: string[] = [];
  const binEntries: string[] = [];
  const binIds = new Map<string, { id: number; uuid: string; base: string; len: number; file: string; hasAudio: boolean; still: boolean }>();
  let nextId = 2;

  // Bin clips: one per source file (footage) and one per voice line.
  const binClip = (file: string, seconds: number, kind: "av" | "audio" | "image", hasAudio: boolean) => {
    const have = binIds.get(file);
    if (have) return have;
    const id = nextId++;
    const base = `clip${id}`;
    // Current Kdenlive links each timeline clip to its bin clip by this uuid (not by kdenlive:id).
    const clipUuid = `{${randomUUID()}}`;
    const len = kind === "image" ? frames(3600) : Math.max(1, frames(seconds));
    const service = kind === "image" ? "qimage" : "avformat-novalidate";
    const name = file.split("/").pop() ?? file;
    producers.push([
      `<producer id="${base}" in="0" out="${len - 1}">`,
      prop("length", len), prop("eof", "pause"), prop("resource", file), prop("mlt_service", service),
      ...(kind === "image" ? [prop("ttl", 25), prop("aspect_ratio", 1), prop("progressive", 1)] : [prop("seekable", 1)]),
      prop("kdenlive:clipname", name), prop("kdenlive:folderid", -1), prop("kdenlive:id", id), prop("kdenlive:control_uuid", clipUuid),
      prop("kdenlive:clip_type", kind === "audio" ? 1 : kind === "image" ? 2 : hasAudio ? 0 : 2),
      `</producer>`,
    ].join("\n"));
    binEntries.push(`  <entry producer="${base}" in="0" out="${len - 1}"/>`);
    const rec = { id, uuid: clipUuid, base, len, file, hasAudio, still: kind === "image" };
    binIds.set(file, rec);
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
        prop("length", bin.len), prop("eof", "pause"), prop("resource", bin.file), prop("mlt_service", bin.still ? "qimage" : "avformat-novalidate"),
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
  const video: string[] = [], film: string[] = [], voice: string[] = [];
  let videoPos = 0, filmPos = 0, voicePos = 0;
  const guides: { comment: string; pos: number; type: number }[] = [];
  let t = 0; // seconds
  for (const [i, c] of clips.entries()) {
    const slot = frames(t + c.duration) - frames(t);
    const at = frames(t);
    const bin = binClip(c.file, c.sourceDuration, c.still ? "image" : "av", c.hasAudio);
    const inF = c.still ? 0 : Math.min(frames(c.start), Math.max(0, bin.len - 1));
    const avail = c.still ? slot : Math.max(1, bin.len - inF); // the footage may end before the slot does
    const used = Math.min(slot, avail);
    // Video
    if (at > videoPos) video.push(`  <blank length="${at - videoPos}"/>`);
    video.push(`  <entry producer="${instance(bin, "v")}" in="${inF}" out="${inF + used - 1}">\n   <property name="kdenlive:id">${bin.id}</property>\n  </entry>`);
    videoPos = at + used;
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
    if (c.label.trim()) guides.push({ comment: `${i + 1}. ${c.label.trim().slice(0, 80)}`, pos: at, type: 0 });
    t += c.duration;
  }
  const total = Math.max(1, frames(t));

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

  const level = opts.filmVolume <= 0.001 ? -60 : Math.round(20 * Math.log10(opts.filmVolume) * 10) / 10;
  const filmVolumeFilter = [
    `  <filter id="filter_filmvolume">`,
    `   <property name="window">75</property>`, `   <property name="max_gain">20dB</property>`,
    `   <property name="mlt_service">volume</property>`, `   <property name="kdenlive_id">volume</property>`,
    `   <property name="level">${level}</property>`,
    `  </filter>`,
  ].join("\n");

  out.push(`<?xml version='1.0' encoding='utf-8'?>`);
  out.push(`<mlt LC_NUMERIC="C" producer="main_bin" version="7.43.0" root="${esc(opts.root)}" title="${esc(opts.title)}">`);
  out.push(`<profile description="HD 1080p 30 fps" width="1920" height="1080" progressive="1" sample_aspect_num="1" sample_aspect_den="1" display_aspect_num="16" display_aspect_den="9" frame_rate_num="${FPS}" frame_rate_den="1" colorspace="709"/>`);
  out.push(...producers);
  out.push([
    `<playlist id="main_bin">`,
    prop("kdenlive:docproperties.version", "1.04"),
    prop("kdenlive:docproperties.kdenliveversion", "22.08.0"),
    prop("kdenlive:docproperties.audioTarget", 1),
    prop("kdenlive:docproperties.videoTarget", 3),
    prop("kdenlive:docproperties.activeTrack", 3),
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
  out.push(playlist("playlist_video", video, false), playlist("playlist_video_b", [], false));
  out.push(trackTractor("tractor_film", "playlist_film", "playlist_film_b", true, "Film sound", filmVolumeFilter));
  out.push(trackTractor("tractor_voice", "playlist_voice", "playlist_voice_b", true, "Voice"));
  out.push(trackTractor("tractor_video", "playlist_video", "playlist_video_b", false, "Video"));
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
    `  <track producer="tractor_video"/>`,
    mix(1, 1), mix(2, 2),
    [
      `  <transition id="transition_video3">`,
      `   <property name="a_track">0</property>`, `   <property name="b_track">3</property>`,
      `   <property name="version">0.1</property>`,
      `   <property name="mlt_service">frei0r.cairoblend</property>`, `   <property name="kdenlive_id">frei0r.cairoblend</property>`,
      `   <property name="internal_added">237</property>`, `   <property name="always_active">1</property>`,
      `  </transition>`,
    ].join("\n"),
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
