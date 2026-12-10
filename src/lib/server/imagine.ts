// AI images for weak Story Cut lines (script mode). Server-only.
// The AI writes one picture per line (with the whole script as context and one shared look), an image
// provider draws it, and the picture becomes the line's clip (a still; renders and AI edits move over it).
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { DEFAULT_IMAGE_STYLE, STORY_IMAGE_PROVIDERS } from "../storyCut";
import type { Asset, StoryCut, StoryCutLine, StoryCutSegment } from "../types";
import type { ReferenceInput } from "../ai/types";
import { ProviderError, throwIfAborted } from "./ai/http";
import { imageProvider } from "./ai/image";
import { activeLlm, chat } from "./ai/llm";
import { findFile, readProject } from "./storage";
import { fitImage, shrinkImage } from "./media";
import { secondsFor } from "./stock";
import { projectCacheDir, saveGeneratedFileFromPath } from "./storage";

const W = 1920, H = 1080;
const MAX_LINES = 60;

const PROMPT_SYSTEM = `You design still pictures for lines of a narrated YouTube video whose own footage doesn't show them.
You get the whole script (for its topic and tone), the picture style, and the numbered lines that need a picture.
1. "character": if the lines are about a recurring person (the narrator's "you", or a named person), describe that person once in 15–30 words: age, look, hair, clothing (e.g. "a 25-year-old man with short black hair and a light stubble, wearing a grey hoodie"). Empty string if no person recurs.
2. For each numbered line write "prompt": one clear picture, 25–60 words, that shows what the line MEANS while it is spoken: who is there, what they are doing, where, their expression, the camera framing.
- Read idioms by their meaning, never word by word: "drop a slightly too honest joke in the group chat" = the person laughing nervously while typing in a group chat on a phone, never dropping anything; "regret being born" = cringing with embarrassment; "your brain attacks you at 3 AM" = lying awake in a dark bedroom, anxious.
- Wherever the recurring person appears, write the "character" description into the prompt word for word, so every picture shows the same person.
- Abstract ideas become a concrete, visible moment. One moment per picture, no split screens or collages.
- No readable text, captions, speech bubbles, phone screens with legible words, logos, brands, celebrities or film characters.
- Vary framing (close-up, medium, wide) and places between neighbouring lines.
Return JSON only: {"character":"…","lines":[{"line":<number>,"prompt":"…"}]}`;

export interface ImagineResult { lines: StoryCutLine[]; segments: StoryCutSegment[]; assets: Asset[]; notes: string }

function parseJsonObject(text: string): Record<string, unknown> {
  const m = text.match(/\{[\s\S]*\}/);
  try { return m ? JSON.parse(m[0]) as Record<string, unknown> : {}; } catch { return {}; }
}

/** Throws a clear error if `providerId` can't be used for story pictures. */
export function requireStoryImageProvider(providerId: string) {
  const allowed = STORY_IMAGE_PROVIDERS.find(p => p.id === providerId);
  if (!allowed) throw new ProviderError("Choose an image model that allows commercial use (FLUX.2 klein 4B or FLUX.1 schnell on Cloudflare, Z-Image on your GPU, or Gemini).", 400);
  const provider = imageProvider(providerId);
  if (!provider) throw new ProviderError("That image model isn't available.", 400);
  const info = provider.info();
  if (!info.configured) throw new ProviderError(`${info.label} isn't set up. ${info.setup}`, 400);
  return { provider, info };
}

/**
 * Makes one picture per line. `save` keeps partial results, so a stop (e.g. Cloudflare's free daily
 * allowance running out) keeps the pictures already made. The old scene stays as an alternative and the fit
 * is cleared, so "Check clips with AI" can compare them.
 */
export async function imagineLines(projectId: string, cut: StoryCut, lineIds: string[], providerId: string, styleText: string, progress: (m: string) => void, save: (r: ImagineResult) => Promise<void>, signal?: AbortSignal): Promise<ImagineResult> {
  const { provider, info } = requireStoryImageProvider(providerId);
  const targets = cut.lines.filter(l => lineIds.includes(l.id) && l.text.trim()).slice(0, MAX_LINES);
  const result: ImagineResult = { lines: [], segments: [], assets: [], notes: "" };
  if (!targets.length) return result;
  const style = styleText.trim().slice(0, 500) || DEFAULT_IMAGE_STYLE;

  const project = await readProject(projectId);
  const person = project.characters.find(c => c.id === cut.characterId) ?? null;
  const sceneOf = new Map(cut.visualScenes.flatMap(s => s.lineIds.map(id => [id, s] as const)));
  const own = (l: StoryCutLine) => l.picturePrompt?.trim() ?? "";
  // Lines with the creator's own prompt need nothing written for them.
  const toWrite = targets.filter(l => !own(l));
  const planned = toWrite.every(l => l.shot?.trim() && sceneOf.has(l.id));

  // 1. Picture prompts. With a scene plan they come from it (no AI call): the line's shot, its scene's place and
  // outfit, and the main character's look. Otherwise the AI writes them for all lines at once (one person, one look).
  const prompts = new Map<string, string>(targets.map(l => [l.id, l.text.trim()]));
  let character = person ? [person.appearance, person.clothing && `default clothing: ${person.clothing}`].filter(Boolean).join("; ") : "";
  let promptsBy = "the line text (no AI)";
  if (!toWrite.length) {
    promptsBy = "your own prompt";
  } else if (planned) {
    for (const l of toWrite) {
      const scene = sceneOf.get(l.id)!;
      const who = `The main character: ${person?.appearance.trim() || "an ordinary young adult"}${scene.outfit ? `, wearing ${scene.outfit}` : ""}.`;
      prompts.set(l.id, `${l.shot!.trim()}\nPlace: ${scene.place || scene.title}.\n${who}`.slice(0, 1500));
    }
    promptsBy = "the scene plan";
  } else if (activeLlm()) {
    progress(`Designing pictures for ${toWrite.length} line${toWrite.length === 1 ? "" : "s"}…`);
    const r = await chat({
      system: PROMPT_SYSTEM, json: true, maxTokens: 4096, onRetry: progress, signal, judge: true,
      messages: [{ role: "user", content: `SCRIPT:\n${cut.script.trim().slice(0, 15000)}\n\nPICTURE STYLE: ${style}${person ? `\n\nTHE RECURRING PERSON (use this as "character"): ${character || person.name}` : ""}\n\nLINES THAT NEED A PICTURE:\n${toWrite.map((l, i) => `${i + 1}. ${l.text.trim()}`).join("\n")}` }],
    });
    const data = parseJsonObject(r.text);
    if (!person) character = typeof data.character === "string" ? data.character.trim().slice(0, 300) : "";
    for (const row of Array.isArray(data.lines) ? data.lines as { line?: unknown; prompt?: unknown }[] : []) {
      const target = toWrite[Number(row.line) - 1];
      const p = typeof row.prompt === "string" ? row.prompt.replace(/\s+/g, " ").trim().slice(0, 1200) : "";
      if (target && p) prompts.set(target.id, p);
    }
    promptsBy = r.provider;
  }
  for (const l of targets) if (own(l)) prompts.set(l.id, own(l).slice(0, 1500));

  // 2. Draw, fit to 1920×1080, save. One at a time (free allowances and the GPU both prefer it).
  const caps = info.caps;
  const aspectRatio = caps.aspectRatios.includes("16:9") ? "16:9" : caps.aspectRatios[0] ?? "1:1";
  const size = caps.sizes.includes("1K") ? "1K" : caps.sizes[0];
  const tmpDir = path.join(projectCacheDir(projectId), "imagine", randomUUID());
  const framesDir = path.join(projectCacheDir(projectId), "frames");
  await fs.mkdir(tmpDir, { recursive: true });
  await fs.mkdir(framesDir, { recursive: true });
  let stopped = "";
  const refused: number[] = [];

  // The main character's reference photos (primary first), shrunk for the model, sent with every picture.
  const references: ReferenceInput[] = [];
  if (person && caps.maxReferences > 0) {
    const ids = [...new Set([person.primaryAssetId, ...person.referenceAssetIds].filter((x): x is string => !!x))].slice(0, Math.min(3, caps.maxReferences));
    for (const [k, assetId] of ids.entries()) {
      const file = await findFile(projectId, assetId);
      if (!file || !file.mimeType.startsWith("image/")) continue;
      const small = path.join(tmpDir, `ref-${k}.jpg`);
      await shrinkImage(file.filePath, small, caps.referenceMaxSide || 1024, signal);
      references.push({ assetId, role: "character", label: `${person.name}, the main character (same face, hair and body)`, mimeType: "image/jpeg", data: (await fs.readFile(small)).toString("base64") });
    }
  }
  /** Without reference photos, one seed per scene keeps its pictures alike (where the model takes a seed). With references
   *  the photos carry the look, and a shared seed only made neighbouring shots copy one composition (Dec 2026), so each line gets its own. */
  const seedFor = (lineId: string) => {
    if (!caps.seed) return undefined;
    const key = (sceneOf.get(lineId)?.id ?? cut.id) + (references.length ? lineId : "");
    let h = 0;
    for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return h % 2_000_000_000;
  };
  try {
    for (const [i, line] of targets.entries()) {
      throwIfAborted(signal);
      const prompt = prompts.get(line.id)!;
      progress(`Picture ${i + 1} of ${targets.length} with ${info.label}…`);
      let out;
      try {
        out = await provider.generate({ prompt: `${prompt}\n\nStyle: ${style}`, negativePrompt: "", settings: { aspectRatio, ...(size ? { size } : {}), count: 1, ...(seedFor(line.id) !== undefined ? { seed: seedFor(line.id) } : {}) }, references, source: null }, progress);
      } catch (e) {
        if (signal?.aborted) throw e;
        // A safety filter refusing one prompt (Cloudflare flags harmless lines such as "regret being born")
        // only skips that line; quota and other errors stop the job.
        const msg = e instanceof Error ? e.message : String(e);
        if (/nsfw|safety|flagged|content polic|blocked/i.test(msg) && !/quota|limit|429/i.test(msg)) {
          refused.push(i + 1);
          progress(`Picture ${i + 1} of ${targets.length} was refused by ${info.label}'s safety filter; skipping that line.`);
          continue;
        }
        if (!result.lines.length) throw e;
        stopped =` Stopped after ${result.lines.length} of ${targets.length} pictures: ${e instanceof Error ? e.message : String(e)}`;
        break;
      }
      const img = out.images[0];
      if (!img) continue;
      const raw = path.join(tmpDir, `raw-${i}`);
      const fitted = path.join(tmpDir, `pic-${i}.jpg`);
      await fs.writeFile(raw, img.data);
      await fitImage(raw, fitted, W, H, signal);
      const thumbTmp = path.join(tmpDir, `thumb-${i}.jpg`);
      await fitImage(fitted, thumbTmp, 480, 270, signal);
      const asset = await saveGeneratedFileFromPath(projectId, fitted, "image/jpeg", `AI picture ${i + 1} - ${line.text.trim().slice(0, 50)}`.replace(/[\\/:*?"<>|]/g, "-"));
      asset.tags = ["generated", "ai-image", info.id];
      asset.notes = `AI picture by ${info.label} (${info.model}) for the line “${line.text.trim().slice(0, 300)}”. Prompt: ${prompt}${character ? ` (person: ${character})` : ""}. Style: ${style}`.slice(0, 2000);
      const thumb = `ai-${asset.id}.jpg`;
      await fs.rename(thumbTmp, path.join(framesDir, thumb));
      const segment: StoryCutSegment = {
        id: randomUUID(), assetId: asset.id, start: 0, end: Math.max(6, Math.ceil(secondsFor(line.text, cut.voice.speed) + 1)),
        frames: [thumb], description: `AI picture: ${prompt.slice(0, 400)}`, narration: "", skip: false,
      };
      result.assets.push(asset);
      result.segments.push(segment);
      const updated: StoryCutLine = {
        ...line, sceneId: segment.id, offset: 0, fit: "",
        options: [segment.id, ...(line.sceneId ? [line.sceneId] : []), ...line.options.filter(o => o !== line.sceneId)].slice(0, 5),
      };
      delete updated.fitNote;
      result.lines.push(updated);
      result.notes = `${result.lines.length} of ${targets.length} pictures made.`;
      await save(result);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
  result.notes = `Made ${result.lines.length} AI picture${result.lines.length === 1 ? "" : "s"} with ${info.label} (prompts by ${promptsBy}${character ? "; one recurring person" : ""}${references.length ? `; ${references.length} reference photo${references.length === 1 ? "" : "s"} of ${person!.name}` : person && !caps.maxReferences ? `; this model can't use ${person.name}'s reference photos, only the description` : ""}).`
    + " The old scene stays as an alternative; run “Check clips with AI” to compare them. Pictures can still show the person differently from line to line: consistency is improved, not guaranteed."
    + (refused.length ? ` The safety filter refused picture${refused.length === 1 ? "" : "s"} ${refused.join(", ")} (of this run's lines); try those lines again or pick a clip.` : "")
    + stopped;
  if (!result.lines.length && refused.length) throw new ProviderError(`${info.label}'s safety filter refused every picture. Try again (the prompts change each time) or pick clips instead.`, 400);
  return result;
}
