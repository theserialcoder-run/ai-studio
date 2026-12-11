// Story Cuts: scene detection, AI scene description, story writing and rendering.
// Server-only. Jobs run in the background one at a time (this laptop has 8 GB RAM);
// results are stored in storycuts.json and imported into the project by the client.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { nowIso } from "../projectModel";
import { linePiece, segmentLength, speakSeconds, styleById, wordBudget, CAMERA_MOVES, MOTION_STRENGTHS, TRANSITION_STYLES, type CameraMove, type KdenliveBlueprintDraft, CAPTION_POSITIONS, CAPTION_Y, type CaptionPosition, type KdenliveBeat, type KdenliveEditPlan, type MotionStrength, type TransitionStyle, type StoryDraft, type StoryFootageSearch, type StoryJob, type StoryJobKind, type StoryJobView } from "../storyCut";
import type { Asset, ID, OnlineSource, StoryCut, StoryCutLine, StoryCutSegment } from "../types";
import { audioProvider, encodeWav, parseWav, trimWavSilence } from "./ai/audio";
import { matchAudioContent, type AudioMatch, type AudioMatchTarget } from "./audioAnalysis";
import { fileKind, type AudioCueKind } from "../audioMatch";
import { ProviderError, throwIfAborted } from "./ai/http";
import { activeLlm, chat } from "./ai/llm";
import { planSearches, searchFootage } from "./footage";
import { imagineLines, requireStoryImageProvider } from "./imagine";
import { youtubeClipsForLines } from "./youtubeClips";
import { fetchStock, planScriptLines, restockLines, runStockSearch, searchStock, secondsFor, stockConfigured } from "./stock";
import { detectScenes, extractFrame, extractFreezeFrame, extractFramesEvery, mediaTools, probe, probeAudioDuration, renderParts, shrinkImage, type Probe, type RenderPart, blankImage, captionImage, integratedLoudness, leadingSilence } from "./media";
import { processState } from "./processState";
import { ownVoiceLine, ownWordStarts, splitVoiceover } from "./voiceover";
import { buildKdenlive, buildSrt, FPS, kdenliveLumaDir, openInKdenlive, type KdenliveAudioCue, type KdenliveClip, type KdenliveOverlayCue } from "./kdenlive";
import { cachedScan, copyLibraryFrame, storeDescriptions, storeScan } from "./library";
import { findFile, isValidId, projectCacheDir, readProject, readSideFile, saveGeneratedFileFromPath, StorageError, updateSideFile } from "./storage";

const MAX_RECORDS = 40;
const MAX_SCENES = 400;
const DESCRIBE_BATCH = 10;

const active = processState("storyJobs", () => new Map<ID, string>()); // job id → progress message
const activityLogs = processState("storyJobActivityLogs", () => new Map<ID, { at: string; message: string }[]>());
const controllers = processState("storyJobControllers", () => new Map<ID, AbortController>());
const queue = processState("storyQueue", () => ({ chain: Promise.resolve() as Promise<unknown> })); // one job at a time

const bad = (msg: string, status = 400): never => { throw new ProviderError(msg, status); };
const framesDir = (projectId: string) => path.join(projectCacheDir(projectId), "frames");
export const FRAME_NAME = /^[A-Za-z0-9_-]{1,80}\.jpg$/;

export function framePath(projectId: string, name: string): string | null {
  return FRAME_NAME.test(name) ? path.join(framesDir(projectId), name) : null;
}

const stillQueue = processState("stillQueue", () => ({ chain: Promise.resolve() as Promise<unknown> })); // one ffmpeg at a time

/**
 * A frame of a footage video at `time` seconds (rounded to 0.1 s), cached in the frames folder.
 * Used for the picture of each script line, so it shows where the line's piece starts.
 */
export async function stillFrame(projectId: string, assetId: string, time: number): Promise<string> {
  if (!isValidId(assetId) || !isFinite(time) || time < 0 || time > 86_400) bad("Invalid frame request.");
  const tenths = Math.round(time * 10);
  const file = framePath(projectId, `still-${assetId}-${tenths}.jpg`);
  if (!file) bad("Invalid frame request.");
  if (existsSync(file!)) return file!;
  const run = stillQueue.chain.then(async () => {
    if (existsSync(file!)) return;
    const src = await findFile(projectId, assetId);
    if (!src) throw new ProviderError("That video is no longer in the project.", 404);
    await fs.mkdir(framesDir(projectId), { recursive: true });
    await extractFrame(src.filePath, tenths / 10, file!);
  });
  stillQueue.chain = run.catch(() => {});
  await run;
  return file!;
}

async function patch(projectId: string, id: ID, changes: Partial<StoryJob>) {
  const updates = changes.status && changes.status !== "running" ? { ...changes, cancelRequested: false } : changes;
  await updateSideFile<StoryJob[]>(projectId, "storycuts", [], list => list.map(j => (j.id === id ? { ...j, ...updates } : j)));
}

export async function listStoryJobs(projectId: string): Promise<StoryJobView[]> {
  const list = await readSideFile<StoryJob[]>(projectId, "storycuts", []);
  const stale = list.filter(j => j.status === "running" && !active.has(j.id));
  if (stale.length) {
    const failure = (j: StoryJob) => j.kind === "footage-search"
      ? "Stopped because the Wonderboy server was closed or restarted. Search again."
      : "Stopped because the Wonderboy server was closed or restarted. Press Resume to continue where it left off.";
    await updateSideFile<StoryJob[]>(projectId, "storycuts", [], cur => cur.map(j => {
      const old = stale.find(s => s.id === j.id);
      return old ? { ...j, status: "failed", cancelRequested: false, error: failure(j), finishedAt: nowIso() } : j;
    }));
    for (const j of stale) Object.assign(j, { status: "failed", cancelRequested: false, error: failure(j) });
  }
  return list.map(j => ({
    ...j,
    progress: active.get(j.id) ?? null,
    activityLog: activityLogs.get(j.id) ?? j.activityLog ?? [],
  }));
}

function reportProgress(id: ID, message: string) {
  if (!active.has(id) || active.get(id) === message) return;
  active.set(id, message);
  const log = activityLogs.get(id) ?? [];
  log.push({ at: nowIso(), message });
  if (log.length > 100) log.shift();
  activityLogs.set(id, log);
}

export async function cancelStoryJob(projectId: string, id: string): Promise<StoryJob> {
  const jobs = await readSideFile<StoryJob[]>(projectId, "storycuts", []);
  const job = jobs.find(j => j.id === id);
  if (!job) bad("Story Cut operation not found.", 404);
  if (job!.status !== "running") return job!;
  const controller = controllers.get(job!.id);
  if (!controller) return bad("This operation is no longer active. Refresh the activity list.", 409);

  reportProgress(job!.id, "Cancelling…");
  await patch(projectId, job!.id, { cancelRequested: true });
  const latest = (await readSideFile<StoryJob[]>(projectId, "storycuts", [])).find(j => j.id === id);
  if (latest?.status === "running") controller.abort();
  return latest ?? job!;
}

async function loadCut(projectId: string, cutId: string): Promise<StoryCut> {
  const project = await readProject(projectId);
  const cut = project.storyCuts.find(c => c.id === cutId);
  if (!cut) bad("Story cut not found. Wait for the project to save and try again.", 404);
  return cut!;
}

/** Validates and queues a background job. */
export async function startStoryJob(projectId: string, body: { kind?: unknown; cutId?: unknown; overwrite?: unknown; sensitivity?: unknown; rescan?: unknown; resume?: unknown; youtube?: unknown; archive?: unknown; ccOnly?: unknown; skipVoice?: unknown; aiEdit?: unknown; analyzeAudio?: unknown; editPrompt?: unknown; musicChoice?: unknown; musicCandidates?: unknown; retrySourceJobId?: unknown; recheckClips?: unknown; keepClips?: unknown; openKdenlive?: unknown; readyPlan?: unknown; replan?: unknown; lineIds?: unknown; includeLoose?: unknown; recheckAll?: unknown; onlineSource?: unknown; imageProvider?: unknown; imageStyle?: unknown; approvedPaid?: unknown }): Promise<StoryJob> {
  const kind = body.kind as StoryJobKind;
  if (!["detect", "describe", "render", "auto", "stock", "check", "kdenlive", "footage-search", "restock", "imagine", "ytclips"].includes(kind)) bad("kind must be detect, describe, render, auto, stock, check, kdenlive, footage-search, restock, imagine or ytclips.");
  const cut = await loadCut(projectId, String(body.cutId ?? ""));
  if (kind !== "describe" && kind !== "stock" && kind !== "footage-search" && kind !== "restock") { const t = await mediaTools(); if (!t.ok) bad(t.error!); }
  if (kind === "footage-search" && body.youtube === false && body.archive !== true) bad("Choose YouTube and/or the Internet Archive.");
  const onlineSource: OnlineSource = body.onlineSource === "pixabay" || body.onlineSource === "youtube" || body.onlineSource === "mixed" ? body.onlineSource : cut.onlineSource;
  if (kind === "stock") {
    if (!cut.script.trim()) bad("Paste your script first.");
    if (onlineSource !== "youtube" && !stockConfigured()) bad("Stock clips need a free Pixabay API key: sign up at pixabay.com, copy your key from pixabay.com/api/docs, add PIXABAY_API_KEY=… to .env.local, then restart Wonderboy. (Or choose “YouTube only”.)");
    if (onlineSource === "youtube" && !activeLlm()) bad("YouTube clips need the AI (it looks at the thumbnails). Set GEMINI_API_KEY in .env.local, then restart Wonderboy.");
  }
  if ((kind === "detect" || kind === "auto") && !cut.sources.length) bad("Add your film (or clips) first.");
  if (kind === "auto") {
    if (!cut.script.trim()) bad("Paste your script first.");
    if (!activeLlm()) bad("Finding clips needs the AI. Set GEMINI_API_KEY in .env.local (free at aistudio.google.com), then restart Wonderboy.");
  }
  if (kind === "check") {
    if (cut.mode !== "script" && cut.mode !== "stock") bad("Checking clips works on script lines (your own footage or clips from the internet).");
    if (!cut.lines.some(l => l.sceneId && l.text.trim())) bad("No line has a clip to check yet. Find clips for your script first.");
    if (!activeLlm()) bad("Checking clips needs the AI. Set GEMINI_API_KEY in .env.local (free at aistudio.google.com), then restart Wonderboy.");
  }
  // restock / imagine: lines rated poor (and loose if asked), or the lines the user chose.
  const weakLineJob = kind === "restock" || kind === "imagine" || kind === "ytclips";
  const includeLoose = weakLineJob && body.includeLoose === true;
  let restockIds: ID[] = [];
  const imageProviderId = kind === "imagine" && typeof body.imageProvider === "string" ? body.imageProvider : "";
  const imageStyle = kind === "imagine" && typeof body.imageStyle === "string" ? body.imageStyle.trim().slice(0, 500) : "";
  if (kind === "imagine") {
    if (cut.mode !== "script" && cut.mode !== "stock") bad("AI pictures for weak lines work on script lines.");
    const { info } = requireStoryImageProvider(imageProviderId);
    // Paid models only start after the user saw the price and confirmed.
    if (info.billing === "paid" && body.approvedPaid !== true) bad(`${info.label} is paid (${info.costNote}). Confirm the price to continue.`);
  }
  if (weakLineJob) {
    if (cut.mode !== "script" && cut.mode !== "stock") bad("Replacing weak clips works on script lines.");
    if (kind === "restock" && !stockConfigured()) bad("Stock clips need a free Pixabay API key: sign up at pixabay.com, copy your key from pixabay.com/api/docs, add PIXABAY_API_KEY=… to .env.local, then restart Wonderboy.");
    const chosen = Array.isArray(body.lineIds) ? new Set(body.lineIds.filter((x): x is string => typeof x === "string")) : null;
    restockIds = cut.lines.filter(l => l.text.trim() && (chosen ? chosen.has(l.id) : l.fit === "poor" || (includeLoose && l.fit === "loose"))).map(l => l.id);
    if (!restockIds.length) bad(chosen ? "Choose at least one line." : `No line is rated poor${includeLoose ? " or loose" : ""}. Run “Check clips with AI” first (ratings are strict now).`);
  }
  if (kind === "describe") {
    if (!cut.segments.some(s => s.frames.length)) bad("Detect scenes first.");
    if (!activeLlm()) bad("Describing scenes needs an AI text model that can see images. Set GEMINI_API_KEY in .env.local (free tier) and restart.");
  }
  const skipVoice = kind === "kdenlive" && body.skipVoice === true;
  const aiEdit = kind === "kdenlive" && body.aiEdit === true;
  const analyzeAudio = aiEdit && body.analyzeAudio === true;
  const editPrompt = typeof body.editPrompt === "string" ? body.editPrompt.trim() : "";
  // Gemini's edit plans from earlier AI edits of this cut: one is reused when its inputs (prompt, timeline,
  // audio list) hash to the same key, so an unchanged edit doesn't ask the AI again.
  const savedDrafts = kind === "kdenlive" && aiEdit
    ? (await readSideFile<StoryJob[]>(projectId, "storycuts", []))
      .filter(j => j.kind === "kdenlive" && j.cutId === cut.id && j.blueprintDraft).map(j => j.blueprintDraft!).slice(0, 20)
    : [];
  let reusedReview: { lines: StoryCutLine[]; notes: string } | undefined;
  // Resuming a check: the line ids the interrupted check (and the checks it resumed) finished.
  let resumeDone: ID[] | undefined;
  // A check covers every line only when asked; a resumed check keeps the scope of the check it continues.
  let recheckAll = kind === "check" && body.recheckAll === true;
  if (kind === "check" && body.retrySourceJobId !== undefined) {
    const previous = typeof body.retrySourceJobId === "string"
      ? (await readSideFile<StoryJob[]>(projectId, "storycuts", [])).find(j => j.id === body.retrySourceJobId && j.kind === "check" && j.cutId === cut.id)
      : undefined;
    if (!previous) bad("The interrupted check is no longer available. Press “Check clips with AI” to check every clip again.");
    resumeDone = previous!.checkedIds ?? [];
    recheckAll = previous!.recheckAll !== false;
  } else if (body.retrySourceJobId !== undefined) {
    if (kind !== "kdenlive" || !aiEdit || typeof body.retrySourceJobId !== "string" || !isValidId(body.retrySourceJobId)) {
      bad("A previous AI Kdenlive job can only be reused for an AI Kdenlive retry.");
    }
    const previous = (await readSideFile<StoryJob[]>(projectId, "storycuts", []))
      .find(candidate => candidate.id === body.retrySourceJobId);
    if (!previous) throw new ProviderError("The previous AI Kdenlive job is no longer available. Start the edit again.", 400);
    if (!["failed", "cancelled"].includes(previous.status) || previous.kind !== "kdenlive" || previous.cutId !== cut.id || !previous.aiEdit) {
      bad("The previous AI Kdenlive job is no longer available. Start the edit again.");
    }
    // Which saved lines are still valid is decided per line when the job runs, against the latest saved cut.
    if (previous.lines?.length) reusedReview = { lines: previous.lines, notes: previous.notes };
  }
  if (aiEdit && editPrompt.length > 12_000) bad("Edit instructions and cues must be 12,000 characters or fewer.");
  // A ready-made edit plan (e.g. written by Claude Code when the text AI is busy): a JSON object in the AI's answer
  // format; it goes through the same validation as the AI's answer.
  let readyPlan = body.readyPlan && typeof body.readyPlan === "object" && !Array.isArray(body.readyPlan) && JSON.stringify(body.readyPlan).length <= 200_000
    ? body.readyPlan as Record<string, unknown> : null;
  if (body.readyPlan !== undefined && !readyPlan) bad("readyPlan must be a JSON object (at most 200 kB).");
  // Same edit direction as the last finished AI edit → reuse its plan (no text AI call, no quota) unless "Plan again
  // with AI" (replan). Cues on lines that are gone or whose words changed are dropped; the rest stays as planned.
  let reusedPlanFrom: string | undefined;
  if (aiEdit && !readyPlan && body.replan !== true) {
    const last = (await readSideFile<StoryJob[]>(projectId, "storycuts", []))
      .filter(j => j.kind === "kdenlive" && j.cutId === cut.id && j.status === "succeeded" && j.aiEdit && (j.editPrompt ?? "") === editPrompt && (j.readyPlan || j.blueprintDraft?.response))
      .sort((a, b) => (b.finishedAt ?? b.createdAt).localeCompare(a.finishedAt ?? a.createdAt))[0];
    if (last) {
      readyPlan = reusablePlan((last.readyPlan ?? last.blueprintDraft!.response) as Record<string, unknown>, cut);
      reusedPlanFrom = last.finishedAt ?? last.createdAt;
    }
  }
  const musicChoice = typeof body.musicChoice === "string" && body.musicChoice ? body.musicChoice : "auto";
  let musicCandidates: ID[] = [];
  if (aiEdit && musicChoice === "selected") {
    const rawCandidates = body.musicCandidates;
    if (!Array.isArray(rawCandidates) || !rawCandidates.length) {
      throw new ProviderError("Select one or more audio tracks for the AI to compare.", 400);
    }
    const candidateIds: string[] = [];
    for (const id of rawCandidates) {
      if (typeof id !== "string") bad("Choose audio files from this project's asset library.");
      candidateIds.push(id);
    }
    musicCandidates = [...new Set(candidateIds)];
    const project = await readProject(projectId);
    if (musicCandidates.length !== candidateIds.length
      || musicCandidates.some(id => !project.assets.some(a => a.id === id && a.kind === "audio"))) {
      bad("Choose audio files from this project's asset library.");
    }
  } else if (aiEdit && musicChoice !== "auto" && musicChoice !== "none") {
    const project = await readProject(projectId);
    if (!project.assets.some(a => a.id === musicChoice && a.kind === "audio")) bad("Choose an audio file from this project's asset library.");
  }
  if (aiEdit && cut.mode !== "script" && cut.mode !== "stock") bad("The AI edit works on script lines (your own footage or clips from the internet).");
  if (aiEdit && !cut.lines.some(l => l.sceneId && l.text.trim())) bad("Find clips for your script before using AI edit.");
  if (aiEdit && !activeLlm()) bad("AI clip selection needs an AI text model that can see images. Configure Gemini or an OpenAI-compatible vision model, then restart Wonderboy.");
  if (kind === "render" || kind === "kdenlive") {
    const clips = clipsFor(cut);
    if (!clips.length) bad(cut.mode === "story" ? "There are no scenes to render." : "No line has a clip yet. Find clips for your script first.");
    if (!skipVoice) {
      const p = audioProvider(cut.voice.providerId);
      if (!p) bad("Choose a voice engine.");
      const info = p!.info();
      if (clips.some(c => c.narration)) {
        if (!info.configured) bad(`${info.label} is not configured: ${info.setup}`);
        if (!info.caps.voices.some(v => v.id === cut.voice.voice)) bad("Choose a voice.");
      }
    }
  }
  const existing = (await readSideFile<StoryJob[]>(projectId, "storycuts", [])).find(j => j.status === "running" && j.cutId === cut.id && j.kind === kind && active.has(j.id));
  if (existing) bad("This step is already running for this story.", 409);
  if (kind === "auto" || kind === "detect" || kind === "describe" || kind === "check") {
    const busyCut = (await readSideFile<StoryJob[]>(projectId, "storycuts", [])).find(j => j.status === "running" && j.cutId === cut.id && j.kind !== "render" && active.has(j.id));
    if (busyCut) bad("Another step is still working on this story. Wait for it to finish.", 409);
  }

  const job: StoryJob = {
    id: randomUUID(), kind, cutId: cut.id, cutTitle: cut.title, status: "running", error: null, notes: "", createdAt: nowIso(), finishedAt: null,
    // A reused plan already names its files: listening again could swap them.
    ...(kind === "kdenlive" ? { skipVoice, aiEdit, ...(aiEdit ? { analyzeAudio: analyzeAudio && !reusedPlanFrom, editPrompt, musicChoice, ...(musicChoice === "selected" ? { musicCandidates } : {}) } : {}) } : {}),
    ...(kind === "kdenlive" && aiEdit && body.recheckClips === true ? { recheckClips: true } : {}),
    ...(kind === "kdenlive" && aiEdit && body.keepClips === true ? { keepClips: true } : {}),
    ...(kind === "kdenlive" && body.openKdenlive === false ? { noOpen: true } : {}),
    ...(kind === "kdenlive" && aiEdit && readyPlan ? { readyPlan } : {}),
    ...(reusedPlanFrom ? { reusedPlanFrom } : {}),
    ...(includeLoose ? { includeLoose } : {}),
    ...(kind === "imagine" ? { imageProvider: imageProviderId, imageStyle } : {}),
    ...(kind === "ytclips" ? { ccOnly: body.ccOnly === true } : {}),
    ...(kind === "check" ? { recheckAll } : {}),
    ...(kind === "stock" ? { onlineSource, ...(onlineSource !== "pixabay" ? { ccOnly: body.ccOnly === true } : {}) } : {}),
  };
  await updateSideFile<StoryJob[]>(projectId, "storycuts", [], cur => [job, ...cur].slice(0, MAX_RECORDS));
  active.set(job.id, "");
  activityLogs.set(job.id, []);
  reportProgress(job.id, "Waiting for the previous job to finish…");
  const controller = new AbortController();
  controllers.set(job.id, controller);
  const sensitivity = typeof body.sensitivity === "number" ? Math.min(0.6, Math.max(0.1, body.sensitivity)) : 0.3;
  const overwrite = body.overwrite === true;
  const rescan = body.rescan === true;
  const resume = body.resume === true;

  queue.chain = queue.chain.then(async () => {
    const progress = (m: string) => reportProgress(job.id, controller.signal.aborted ? "Cancelling…" : m);
    try {
      throwIfAborted(controller.signal);
      const fresh = await loadCut(projectId, cut.id).catch(() => cut);
      if (kind === "detect") await runDetect(projectId, fresh, job, sensitivity, progress, controller.signal);
      if (kind === "describe") await runDescribe(projectId, fresh, job, overwrite, progress, controller.signal);
      if (kind === "render") await runRender(projectId, fresh, job, progress, controller.signal);
      if (kind === "kdenlive") await runKdenlive(projectId, fresh, job, progress, controller.signal, skipVoice, reusedReview, savedDrafts);
      if (kind === "check") await runCheck(projectId, fresh, job, resume, resumeDone, recheckAll, progress, controller.signal);
      if (kind === "auto") await runAuto(projectId, fresh, job, sensitivity, rescan, progress, controller.signal);
      if (kind === "footage-search") {
        await runFootageSearch(projectId, fresh, job, {
          youtube: body.youtube !== false,
          archive: body.archive === true,
          ccOnly: body.ccOnly === true,
        }, progress, controller.signal);
      }
      if (kind === "restock") {
        const r = await restockLines(projectId, fresh, restockIds, progress, part => patch(projectId, job.id, { lines: part.lines, segments: part.segments, assets: part.assets, notes: part.notes }), controller.signal);
        throwIfAborted(controller.signal);
        await patch(projectId, job.id, { status: "succeeded", lines: r.lines, segments: r.segments, assets: r.assets, notes: r.notes, finishedAt: nowIso() });
      }
      if (kind === "ytclips") {
        const r = await youtubeClipsForLines(projectId, fresh, restockIds, body.ccOnly === true, progress, part => patch(projectId, job.id, { lines: part.lines, segments: part.segments, assets: part.assets, notes: part.notes }), controller.signal);
        throwIfAborted(controller.signal);
        await patch(projectId, job.id, { status: "succeeded", lines: r.lines, segments: r.segments, assets: r.assets, notes: r.notes, finishedAt: nowIso() });
      }
      if (kind === "imagine") {
        const r = await imagineLines(projectId, fresh, restockIds, imageProviderId, imageStyle, progress, part => patch(projectId, job.id, { lines: part.lines, segments: part.segments, assets: part.assets, notes: part.notes }), controller.signal);
        throwIfAborted(controller.signal);
        await patch(projectId, job.id, { status: "succeeded", lines: r.lines, segments: r.segments, assets: r.assets, notes: r.notes, finishedAt: nowIso() });
      }
      if (kind === "stock") await runOnline(projectId, fresh, job, onlineSource, body.ccOnly === true, progress, controller.signal);
    } catch (e) {
      const cancelled = controller.signal.aborted;
      const message = cancelled ? "Cancelled." : e instanceof ProviderError || e instanceof StorageError ? e.message : `Unexpected error: ${e instanceof Error ? e.message : String(e)}`;
      if (!cancelled && !(e instanceof ProviderError) && !(e instanceof StorageError)) console.error(e);
      await patch(projectId, job.id, { status: cancelled ? "cancelled" : "failed", error: cancelled ? null : message, finishedAt: nowIso() }).catch(() => {});
    } finally {
      try {
        await patch(projectId, job.id, { activityLog: activityLogs.get(job.id) ?? [] });
      } catch (e) {
        console.error("Could not save Story Cut activity log:", e);
      }
      active.delete(job.id);
      activityLogs.delete(job.id);
      controllers.delete(job.id);
    }
  });
  return job;
}

async function runFootageSearch(
  projectId: string,
  cut: StoryCut,
  job: StoryJob,
  options: { youtube: boolean; archive: boolean; ccOnly: boolean },
  progress: (message: string) => void,
  signal: AbortSignal,
) {
  throwIfAborted(signal);
  progress("Planning search queries…");
  const plan = await planSearches(projectId, { cutId: cut.id, notes: cut.footageNotes }, signal);
  throwIfAborted(signal);
  const searches: StoryFootageSearch[] = plan.searches.map(search => ({
    ...search,
    status: "queued",
    results: [],
    error: null,
  }));
  await patch(projectId, job.id, { footageSearches: searches, footageLinks: plan.links, footageBy: plan.by });

  for (const [index, search] of searches.entries()) {
    searches[index] = { ...search, status: "running" };
    progress(`Searching ${index + 1}/${searches.length}: ${search.query}`);
    await patch(projectId, job.id, { footageSearches: searches });
    try {
    throwIfAborted(signal);
      const result = await searchFootage({
        query: search.query,
        youtube: options.youtube,
        archive: options.archive,
        ccOnly: options.ccOnly,
        limit: 8,
      }, signal);
      const error = result.errors.join(" ");
      searches[index] = {
        ...searches[index],
        status: error && result.results.length === 0 ? "failed" : "succeeded",
        results: result.results,
        error: error || null,
      };
    } catch (e) {
      if (signal.aborted) {
        for (let i = index; i < searches.length; i++) {
          if (searches[i].status === "queued" || searches[i].status === "running") {
            searches[i] = { ...searches[i], status: "cancelled", error: "Cancelled." };
          }
        }
        await patch(projectId, job.id, { footageSearches: searches });
        throw e;
      }
      if (!(e instanceof ProviderError)) console.error(e);
      searches[index] = {
        ...searches[index],
        status: "failed",
        error: e instanceof Error ? e.message : String(e),
      };
    }
    await patch(projectId, job.id, { footageSearches: searches });
  }

  const failed = searches.filter(search => search.status === "failed");
  if (searches.length > 0 && failed.length === searches.length) {
    throw new ProviderError(`All ${searches.length} footage searches failed. ${failed.map(search => search.error).filter(Boolean).join(" ")}`, 502);
  }
  const results = searches.reduce((count, search) => count + search.results.length, 0);
  const notes = `${searches.length} searches · ${results} results${plan.links.length ? ` · ${plan.links.length} links from notes` : ""}${failed.length ? ` · ${failed.length} search${failed.length === 1 ? "" : "es"} failed` : ""}`;
  throwIfAborted(signal);
  await patch(projectId, job.id, { status: "succeeded", notes, finishedAt: nowIso() });
}

/* ---------------------------------------------------------------- detect */

async function runDetect(projectId: string, cut: StoryCut, job: StoryJob, sensitivity: number, progress: (m: string) => void, signal: AbortSignal) {
  const segments = await detectSegments(projectId, cut, sensitivity, progress, undefined, signal);
  throwIfAborted(signal);
  const total = segments.reduce((n, s) => n + segmentLength(s), 0);
  await patch(projectId, job.id, { status: "succeeded", segments, notes: `${segments.length} scenes, ${Math.round(total)} s of footage.`, finishedAt: nowIso() });
}

/** Asset id → Video Library id for the project's library videos. */
async function libraryIdsOf(projectId: string): Promise<Map<ID, ID>> {
  const project = await readProject(projectId).catch(() => null);
  return new Map((project?.assets ?? []).filter(a => a.libraryId).map(a => [a.id, a.libraryId!]));
}

/** Keeps the longest scenes (more usable under a voice line), in film order. */
function keepLongest<T extends { start: number; end: number }>(scenes: T[], max: number): T[] {
  return scenes.length > max ? [...scenes].sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, max).sort((a, b) => a.start - b.start) : scenes;
}

/**
 * Finds scenes in the cut's sources and saves keyframes. Deletes the cut's old keyframes.
 * A whole Video Library video reuses its saved scan (scenes, keyframes, descriptions) when one exists
 * at this sensitivity, and a fresh scan of one is saved to the library for every other project.
 */
async function detectSegments(projectId: string, cut: StoryCut, sensitivity: number, progress: (m: string) => void, totalSources = cut.sources.length, signal?: AbortSignal): Promise<StoryCutSegment[]> {
  // Higher "sensitivity" in the UI = more cuts = lower ffmpeg scene threshold.
  const threshold = Math.round((0.7 - sensitivity) * 100) / 100;
  const found: (StoryCutSegment & { file: string })[] = [];
  // Each video gets a fair share of the scene limit, so one busy video (a meme compilation) can't crowd out the rest.
  const perVideo = Math.max(15, Math.floor(MAX_SCENES / Math.max(1, totalSources)));
  const seen = new Set<string>();
  const libraryOf = await libraryIdsOf(projectId);
  const toStore: { libraryId: ID; truncated: boolean; segs: (StoryCutSegment & { file: string })[] }[] = [];
  await fs.mkdir(framesDir(projectId), { recursive: true });
  for (const [i, src] of cut.sources.entries()) {
    throwIfAborted(signal);
    const f = await findFile(projectId, src.assetId);
    if (!f) bad("A footage file is missing from the project.");
    const pr = await probe(f!.filePath, signal);
    const st = await fs.stat(f!.filePath);
    const same = `${st.size}:${src.start ?? ""}:${src.end ?? ""}`;
    if (seen.has(same)) continue; // the same file added twice
    seen.add(same);
    const start = Math.min(Math.max(0, src.start ?? 0), Math.max(0, pr.duration - 1));
    const end = src.end && src.end > start + 1 ? Math.min(src.end, pr.duration) : pr.duration;
    const label = cut.sources.length > 1 ? ` (video ${i + 1} of ${cut.sources.length})` : "";
    const whole = start < 0.05 && end > pr.duration - 0.05;
    const libraryId = whole ? libraryOf.get(src.assetId) : undefined;

    const cached = libraryId ? await cachedScan(libraryId, threshold, perVideo).catch(() => null) : null;
    if (cached) {
      progress(`Reusing the saved scenes from the Video Library${label}…`);
      for (const s of keepLongest(cached.scenes, perVideo)) {
        const frames: string[] = [];
        for (const fr of s.frames) {
          throwIfAborted(signal);
          const name = `${randomUUID()}.jpg`;
          if (await copyLibraryFrame(fr, path.join(framesDir(projectId), name))) frames.push(name);
        }
        found.push({ id: randomUUID(), assetId: src.assetId, start: s.start, end: s.end, frames, description: s.description, narration: "", skip: false, file: f!.filePath });
      }
    } else {
      const all = await detectScenes(f!.filePath, start, end, threshold, frac => progress(`Finding scenes${label}… ${Math.round(frac * 100)}%`), signal);
      const segs = keepLongest(all, perVideo).map(s => ({ id: randomUUID(), assetId: src.assetId, start: s.start, end: s.end, frames: [] as string[], description: "", narration: "", skip: false, file: f!.filePath }));
      found.push(...segs);
      if (libraryId) toStore.push({ libraryId, truncated: all.length > perVideo, segs });
    }
    if (found.length > MAX_SCENES) bad(`Found more than ${MAX_SCENES} scenes. Set a shorter start/end range, or lower the sensitivity.`);
  }

  const todo = found.filter(s => !s.frames.length);
  for (const [i, s] of todo.entries()) {
    throwIfAborted(signal);
    progress(`Saving keyframes… ${i + 1} of ${todo.length}`);
    const len = segmentLength(s);
    const times = len < 3 ? [s.start + len / 2] : [s.start + len * 0.3, s.start + len * 0.7];
    for (const t of times) {
      const name = `${randomUUID()}.jpg`;
      await extractFrame(s.file, t, path.join(framesDir(projectId), name), signal);
      s.frames.push(name);
    }
  }
  for (const t of toStore) {
    throwIfAborted(signal);
    progress("Saving the scenes to the Video Library…");
    await storeScan(t.libraryId, {
      threshold, limit: perVideo, truncated: t.truncated,
      scenes: t.segs.map(s => ({ start: s.start, end: s.end, framePaths: s.frames.map(fr => path.join(framesDir(projectId), fr)), description: "" })),
    }).catch(e => console.error("Could not save the scan to the Video Library:", e));
  }
  const segments: StoryCutSegment[] = found.map(s => ({ id: s.id, assetId: s.assetId, start: s.start, end: s.end, frames: s.frames, description: s.description, narration: "", skip: false }));
  // Old keyframes of this cut are no longer referenced once the client imports the new scenes.
  throwIfAborted(signal);
  for (const s of cut.segments) for (const fr of s.frames) { const p = framePath(projectId, fr); if (p) await fs.rm(p, { force: true }); }
  return segments;
}

/** Every scene of one video of a cut (ffmpeg scene detection + keyframes), for picking a line's clip by hand.
 *  Returned, not saved: the client appends the scenes it doesn't have yet. Reuses/saves the Video Library scan. */
export async function findVideoScenes(projectId: string, body: { cutId?: unknown; assetId?: unknown; sensitivity?: unknown }, signal?: AbortSignal): Promise<StoryCutSegment[]> {
  const cut = await loadCut(projectId, String(body.cutId ?? ""));
  const assetId = String(body.assetId ?? "");
  const project = await readProject(projectId);
  const asset = project.assets.find(a => a.id === assetId);
  if (!asset || asset.kind !== "video") bad("Pick a video: pictures have no scenes.");
  const sens = typeof body.sensitivity === "number" && body.sensitivity >= 0 && body.sensitivity <= 0.6 ? body.sensitivity : 0.3;
  // A scan of a long video takes minutes on a laptop: keep it per file + sensitivity (cache/scenes), reuse while its keyframes exist.
  const f = await findFile(projectId, assetId);
  if (!f) bad("This video's file is missing.");
  const st = await fs.stat(f!.filePath);
  const dir = path.join(projectCacheDir(projectId), "scenes");
  const cacheFile = path.join(dir, `${assetId}-${sens}.json`);
  const key = `${st.size}:${st.mtimeMs}`;
  try {
    const c = JSON.parse(await fs.readFile(cacheFile, "utf8")) as { key: string; segments: StoryCutSegment[] };
    if (c.key === key && c.segments.every(sg => sg.frames.every(fr => { const fp = framePath(projectId, fr); return !!fp && existsSync(fp); }))) {
      return c.segments.map(sg => ({ ...sg, id: randomUUID() }));
    }
  } catch { /* no cache yet */ }
  // segments: [] so detectSegments doesn't delete the keyframes of the cut's existing scenes.
  const found = await detectSegments(projectId, { ...cut, sources: [{ assetId, start: null, end: null }], segments: [] }, sens, () => {}, 1, signal);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(cacheFile, JSON.stringify({ key, segments: found }));
  return found;
}

/** Saves new scene descriptions of library videos back to the library, so other projects get them too. */
async function rememberDescriptions(projectId: string, segments: StoryCutSegment[], descriptions: Record<ID, string>) {
  const libraryOf = await libraryIdsOf(projectId);
  const byVideo = new Map<ID, { start: number; end: number; description: string }[]>();
  for (const s of segments) {
    const lib = libraryOf.get(s.assetId);
    const d = descriptions[s.id];
    if (!lib || !d) continue;
    byVideo.set(lib, [...(byVideo.get(lib) ?? []), { start: s.start, end: s.end, description: d }]);
  }
  for (const [lib, items] of byVideo) await storeDescriptions(lib, items).catch(e => console.error("Could not save descriptions to the Video Library:", e));
}

/* -------------------------------------------------------------- describe */

function parseJsonObject(text: string): Record<string, unknown> {
  const t = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* fall through */ } }
  throw new ProviderError("The AI's answer wasn't valid JSON. Try again.", 502);
}

const DESCRIBE_SYSTEM = `You describe scenes of video footage for a narrator who will write a NEW, original story over them.
For each scene you get 1–2 still frames. In 1–3 plain sentences describe what a viewer sees:
- the people: apparent age range, gender presentation, expression and emotion, clothing, what they do, how they relate to each other;
- the setting, time of day, weather, mood, and the framing (close-up, wide, etc.);
- if the two frames differ, what changes.
Never identify real people, actors or the film. Refer to people by appearance ("a young woman in a white dress"); when the same-looking person appears again, use the same description so the writer can tell it's the same person.
Return JSON only: {"scenes":[{"scene":<number>,"description":"…"}]}`;

async function runDescribe(projectId: string, cut: StoryCut, job: StoryJob, overwrite: boolean, progress: (m: string) => void, signal: AbortSignal) {
  const r = await describeSegments(projectId, cut.segments, overwrite, progress, d => patch(projectId, job.id, { descriptions: d }), signal);
  throwIfAborted(signal);
  if (r.targets === 0) {
    await patch(projectId, job.id, { status: "succeeded", descriptions: {}, notes: "Every scene already has a description.", finishedAt: nowIso() });
    return;
  }
  const n = Object.keys(r.descriptions).length;
  const missed = r.targets - n;
  await patch(projectId, job.id, {
    status: "succeeded", descriptions: r.descriptions, finishedAt: nowIso(),
    notes: `Described ${n} scenes with ${r.provider}.${missed ? ` ${missed} came back empty; describe them yourself or run again.` : ""}`,
  });
}

/** Describes scenes without a description (or all, with `overwrite`) from their keyframes, in batches. */
async function describeSegments(projectId: string, segments: StoryCutSegment[], overwrite: boolean, progress: (m: string) => void, onBatch: (d: Record<ID, string>) => Promise<void>, signal?: AbortSignal): Promise<{ descriptions: Record<ID, string>; provider: string; targets: number }> {
  const targets = segments.filter(s => s.frames.length && (overwrite || !s.description.trim()));
  if (!targets.length) return { descriptions: {}, provider: "", targets: 0 };
  const descriptions: Record<ID, string> = {};
  const batches = Math.ceil(targets.length / DESCRIBE_BATCH);
  let provider = "";
  try {
    for (let b = 0; b < batches; b++) {
      throwIfAborted(signal);
      const batch = targets.slice(b * DESCRIBE_BATCH, (b + 1) * DESCRIBE_BATCH);
      progress(`Looking at scenes ${b * DESCRIBE_BATCH + 1}–${b * DESCRIBE_BATCH + batch.length} of ${targets.length}…`);
      const images: { mimeType: string; data: string }[] = [];
      const lines: string[] = [];
      for (const [i, s] of batch.entries()) {
        const first = images.length + 1;
        for (const fr of s.frames) {
          const p = framePath(projectId, fr);
          if (p && existsSync(p)) images.push({ mimeType: "image/jpeg", data: (await fs.readFile(p)).toString("base64") });
        }
        const n = images.length - first + 1;
        lines.push(`Scene ${i + 1} (${segmentLength(s).toFixed(1)} s): ${n ? `image${n > 1 ? "s" : ""} ${first}${n > 1 ? `–${images.length}` : ""}` : "no image"}`);
      }
      const r = await chat({
        system: DESCRIBE_SYSTEM, json: true, maxTokens: 4096, onRetry: progress, signal,
        messages: [{ role: "user", content: `The images below are in order.\n${lines.join("\n")}\n\nDescribe scenes 1–${batch.length}.`, images }],
      });
      provider = r.provider;
      const data = parseJsonObject(r.text);
      const scenes = Array.isArray(data.scenes) ? data.scenes as { scene?: unknown; description?: unknown }[] : [];
      for (const sc of scenes) {
        const idx = Number(sc.scene) - 1;
        if (batch[idx] && typeof sc.description === "string" && sc.description.trim()) descriptions[batch[idx].id] = sc.description.trim().slice(0, 800);
      }
      await onBatch({ ...descriptions });
      await rememberDescriptions(projectId, batch, descriptions);
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    if (Object.keys(descriptions).length) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ProviderError(`${msg} (${Object.keys(descriptions).length} of ${targets.length} scenes were described and kept; run it again to continue.)`, 502);
    }
    throw e;
  }
  return { descriptions, provider, targets: targets.length };
}

/* ----------------------------------------------------------------- story */

const STORY_SYSTEM = `You write voiceover narration for short YouTube story videos made from existing footage (stock clips and public-domain films).
Rules:
- Write a NEW, ORIGINAL story. Never retell, explain or mention the source film, its actors, or that this is footage.
- The people on screen become your characters. Give them names. Use the scene descriptions to keep each person consistent: the same-looking person is the same character.
- Each scene's narration must fit what is on screen at that moment (who is visible, what they do, the mood), so the pictures feel like they illustrate the story.
- Respect each scene's word budget: never exceed it. Narration may be shorter, or empty ("") to let a picture breathe. You may set "skip": true for scenes that don't fit the story at all (keep most scenes).
- Open with a strong hook in the first scene. Build tension. End with a satisfying ending, twist or moral.
- Plain spoken English for text-to-speech: short sentences, no stage directions, no emojis, no headings, no quotation of on-screen text.
Return JSON only: {"title":"…","summary":"one-sentence logline","segments":[{"scene":<number>,"narration":"…","skip":false}]}`;

export async function writeStory(projectId: string, body: { cutId?: unknown; style?: unknown; instructions?: unknown }): Promise<StoryDraft & { provider: string }> {
  const cut = await loadCut(projectId, String(body.cutId ?? ""));
  if (!activeLlm()) bad("Writing the story needs an AI text model. Set GEMINI_API_KEY in .env.local (free tier) and restart.");
  if (!cut.segments.length) bad("Detect scenes first.");
  if (!cut.segments.some(s => s.description.trim())) bad("Describe the scenes first (step 2), or type short descriptions yourself, so the story can match the pictures.");
  const style = styleById(typeof body.style === "string" ? body.style : cut.style);
  const instructions = (typeof body.instructions === "string" ? body.instructions : cut.instructions).trim().slice(0, 2000);
  if (style.id === "custom" && !instructions) bad("Write your story instructions, or choose a style.");

  const scenes = cut.segments.map((s, i) => {
    const len = segmentLength(s);
    return `Scene ${i + 1} (${len.toFixed(1)} s, budget ${wordBudget(len, cut.voice.speed)} words)${s.skip ? " [currently skipped]" : ""}: ${s.description.trim() || "(no description; keep narration general or empty)"}`;
  });
  const totalWords = cut.segments.filter(s => !s.skip).reduce((n, s) => n + wordBudget(segmentLength(s), cut.voice.speed), 0);
  const prompt = [
    `Story style: ${style.prompt || "(see instructions)"}`,
    instructions ? `Extra instructions from the creator: ${instructions}` : "",
    `There are ${cut.segments.length} scenes in this order (total budget about ${totalWords} words):`,
    scenes.join("\n"),
  ].filter(Boolean).join("\n\n");

  const r = await chat({ system: STORY_SYSTEM, json: true, maxTokens: 8192, messages: [{ role: "user", content: prompt }] });
  const data = parseJsonObject(r.text);
  const narrations: Record<ID, string> = {};
  const skips: ID[] = [];
  for (const sg of Array.isArray(data.segments) ? data.segments as { scene?: unknown; narration?: unknown; skip?: unknown }[] : []) {
    const seg = cut.segments[Number(sg.scene) - 1];
    if (!seg) continue;
    narrations[seg.id] = typeof sg.narration === "string" ? sg.narration.replace(/\s+/g, " ").trim().slice(0, 2000) : "";
    if (sg.skip === true) skips.push(seg.id);
  }
  if (!Object.keys(narrations).length) bad("The AI returned no narration. Try again.", 502);
  return {
    title: typeof data.title === "string" ? data.title.trim().slice(0, 120) : "",
    summary: typeof data.summary === "string" ? data.summary.trim().slice(0, 400) : "",
    narrations, skips, provider: r.provider,
  };
}


/* ----------------------------------------------------------- script mode */

/** 1-based video number of each source (in the order the user added them). */
function videoNumbers(cut: StoryCut): Map<ID, number> {
  return new Map(cut.sources.map((s, i) => [s.assetId, i + 1]));
}

/** Mixing applies only with more than one video that actually has scenes. */
/** Several of the user's own videos are mixed (stock clips added for weak lines don't count as videos). */
function mixing(cut: StoryCut): boolean {
  const sources = new Set(cut.sources.map(s => s.assetId));
  return cut.mix && new Set(cut.segments.map(s => s.assetId).filter(id => sources.has(id))).size > 1;
}

function sceneCatalogue(cut: StoryCut): string {
  const vid = videoNumbers(cut);
  const multi = cut.sources.length > 1;
  return cut.segments.map((s, i) => `Scene ${i + 1}${multi ? ` [video ${vid.get(s.assetId) ?? "?"}]` : ""} (${segmentLength(s).toFixed(1)} s): ${s.description.trim() || "(no description)"}`).join("\n");
}

function requireScriptInputs(cut: StoryCut) {
  if (!activeLlm()) bad("This needs an AI text model. Set GEMINI_API_KEY in .env.local (free tier) and restart.");
  if (!cut.script.trim()) bad("Paste your script first.");
  if (!cut.segments.length) bad("Detect scenes first.");
  if (!cut.segments.some(s => s.description.trim())) bad("Describe the scenes first (step 2), so the AI knows who is in each one.");
}

const CAST_SYSTEM = `You cast a script using people who appear in existing film footage.
You get the script and a numbered list of scene descriptions. Identify the script's main on-screen characters (max 8) and, for each, choose the person in the footage who appears often enough and fits best (age, gender presentation, look, the roles they play in scenes).
Describe that person by their recurring appearance exactly as the scene descriptions do (e.g. "old man in a grey coat"), so they can be found again. Never name real actors.
If nobody in the footage fits a character, set "look" to "" .
Return JSON only: {"cast":[{"name":"…","look":"…"}]}`;

export async function suggestCast(projectId: string, body: { cutId?: unknown }): Promise<{ cast: { name: string; look: string }[]; provider: string }> {
  const cut = await loadCut(projectId, String(body.cutId ?? ""));
  requireScriptInputs(cut);
  return castFor(cut);
}

async function castFor(cut: StoryCut, progress?: (m: string) => void, signal?: AbortSignal): Promise<{ cast: { name: string; look: string }[]; provider: string }> {
  const r = await chat({
    system: CAST_SYSTEM, json: true, maxTokens: 2048, onRetry: progress, signal,
    messages: [{ role: "user", content: `SCRIPT:\n${cut.script.trim().slice(0, 20000)}\n\nFOOTAGE SCENES:\n${sceneCatalogue(cut)}` }],
  });
  const data = parseJsonObject(r.text);
  const cast = (Array.isArray(data.cast) ? data.cast as { name?: unknown; look?: unknown }[] : [])
    .map(m => ({ name: typeof m.name === "string" ? m.name.trim().slice(0, 80) : "", look: typeof m.look === "string" ? m.look.trim().slice(0, 200) : "" }))
    .filter(m => m.name).slice(0, 8);
  if (!cast.length) bad("The AI found no characters in the script. Add the cast yourself.", 502);
  return { cast, provider: r.provider };
}

const MATCH_SYSTEM = `You are a film editor. You illustrate a narrated script with scenes from existing footage.
1. Split the script into narration lines in reading order. Keep the script's own words (fix only obvious typos). Each line is one or two short sentences, at most MAX_WORDS words. Drop headings and stage directions; keep only what the narrator says.
2. For each line, choose up to 3 scenes (by number, best first) that show it: the right character (use the cast's looks), the action, the setting and the mood. When a line names a character, prefer scenes where that character's look is visible. Prefer scenes at least as long as the line takes to speak (about 2.4 words per second).
3. Use each scene as a first choice at most once across all lines, and keep the story's visual flow (avoid jumping between very different places without reason).
Return JSON only: {"lines":[{"text":"…","scenes":[<n>,<n>,<n>]}]}`;

const MIX_RULES = `
MIXING (most important): the footage comes from VIDEOS different videos, marked [video N]. The finished film must use all of them about equally: each video for roughly 1 in VIDEOS lines, and never the same video for more than 2 lines in a row. Variety matters more than a perfect match or the same face: a character may be shown by different people in different videos. For each line give up to 5 scenes, taken from at least 2 different videos.`;

export async function matchScript(projectId: string, body: { cutId?: unknown }): Promise<{ lines: StoryCutLine[]; notes: string; provider: string }> {
  const cut = await loadCut(projectId, String(body.cutId ?? ""));
  requireScriptInputs(cut);
  return matchFor(cut);
}

/**
 * The model doesn't always answer with bare numbers: with "[video N]" labels in the list it may
 * write "Scene 12", "12 [video 3]", "video 3, scene 12" or {"scene":12,"video":3}. Take the scene number.
 */
function sceneNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const m = v.match(/scene\s*#?\s*(\d+)/i) ?? v.replace(/\[?video\s*\d+\]?/gi, "").match(/\d+/);
    return m ? Number(m[1] ?? m[0]) : NaN;
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return sceneNumber(o.scene ?? o.number ?? o.n ?? o.id ?? o.index);
  }
  return NaN;
}

async function matchFor(cut: StoryCut, progress?: (m: string) => void, signal?: AbortSignal): Promise<{ lines: StoryCutLine[]; notes: string; provider: string }> {
  const lengths = cut.segments.map(segmentLength).sort((a, b) => a - b);
  const median = lengths[Math.floor(lengths.length / 2)] ?? 5;
  const maxWords = Math.min(30, Math.max(10, wordBudget(median * 1.6, cut.voice.speed)));
  const mix = mixing(cut);
  const videos = new Set(cut.segments.map(s => s.assetId)).size;
  const cast = cut.cast.filter(m => m.name.trim());
  const prompt = [
    cast.length ? `CAST (character = person in the footage${mix ? "; a soft preference only, variety comes first" : ""}):\n${cast.map(m => `${m.name} = ${m.look || "(not in the footage)"}`).join("\n")}` : "CAST: not given; infer who is who from the descriptions.",
    `SCRIPT:\n${cut.script.trim().slice(0, 20000)}`,
    `FOOTAGE SCENES:\n${sceneCatalogue(cut)}`,
  ].join("\n\n");
  const system = MATCH_SYSTEM.replace("MAX_WORDS", String(maxWords)) + (mix ? MIX_RULES.replace(/VIDEOS/g, String(videos)) : "");
  const r = await chat({ system, json: true, maxTokens: 16384, onRetry: progress, signal, messages: [{ role: "user", content: prompt }] });
  const data = parseJsonObject(r.text);
  const raw = (Array.isArray(data.lines) ? data.lines as { text?: unknown; scenes?: unknown; scene?: unknown }[] : [])
    .filter(l => typeof l.text === "string" && l.text.trim()).slice(0, 500);
  if (!raw.length) bad("The AI returned no lines. Try again.", 502);

  const segById = new Map(cut.segments.map(s => [s.id, s]));
  const used = new Set<ID>();
  const perVideo = new Map<ID, number>();
  const cap = Math.ceil(raw.length / Math.max(1, videos)) + 1; // fair share per video, plus one
  let unmatched = 0;
  let reassigned = 0;
  let noSuggestions = 0;
  let previous: ID | null = null;

  const lines: StoryCutLine[] = raw.map(l => {
    const picks = Array.isArray(l.scenes) ? l.scenes : l.scenes != null ? [l.scenes] : l.scene != null ? [l.scene] : [];
    let options = [...new Set(picks.map(n => cut.segments[sceneNumber(n) - 1]?.id).filter((x): x is ID => !!x))].slice(0, mix ? 5 : 3);
    if (!options.length) noSuggestions++;
    const free = options.filter(o => !used.has(o));
    let sceneId: ID | null = free[0] ?? null;
    if (mix) {
      // Among the AI's suggestions, prefer the least-used video (AI order breaks ties), avoiding the previous line's video.
      const score = (o: ID) => { const a = segById.get(o)!.assetId; return (perVideo.get(a) ?? 0) * 2 + (a === previous ? 1 : 0); };
      sceneId = [...free].sort((a, b) => score(a) - score(b))[0] ?? null;
      const least = Math.min(...[...new Set(cut.segments.map(s => s.assetId))].map(a => perVideo.get(a) ?? 0));
      // A little slack (least + 2) so a good match wins over strict rotation; the cap still keeps it fair.
      const overused = (id: ID | null) => { const n = id ? perVideo.get(segById.get(id)!.assetId) ?? 0 : Infinity; return n >= cap || n > least + 2; };
      if (overused(sceneId)) {
        // Every suggestion is from an overused video (or none is left): take an unused scene from the least-used video, at random.
        const counts = [...new Set(cut.segments.map(s => s.assetId))].map(a => ({ a, n: perVideo.get(a) ?? 0 })).sort((x, y) => x.n - y.n);
        for (const { a } of counts) {
          const pool = cut.segments.filter(s => s.assetId === a && !used.has(s.id) && s.assetId !== previous);
          if (pool.length) { sceneId = pool[Math.floor(Math.random() * pool.length)].id; reassigned++; break; }
        }
        if (sceneId && !options.includes(sceneId)) options = [sceneId, ...options].slice(0, 5);
      }
    }
    if (sceneId) {
      used.add(sceneId);
      const a = segById.get(sceneId)!.assetId;
      perVideo.set(a, (perVideo.get(a) ?? 0) + 1);
      previous = a;
    } else unmatched++;
    return { id: randomUUID(), text: String(l.text).replace(/\s+/g, " ").trim().slice(0, 1000), sceneId, options, offset: 0, fit: "" as const, query: "", stock: [] };
  });

  const vid = videoNumbers(cut);
  const spread = cut.sources.length > 1
    ? ` Clips per video: ${cut.sources.map(s => `video ${vid.get(s.assetId)}: ${perVideo.get(s.assetId) ?? 0}`).join(", ")}.${reassigned ? ` ${reassigned} picked at random from less-used videos to keep the mix even: check they fit.` : ""}`
    : "";
  return {
    lines, provider: r.provider,
    notes: `${lines.length} lines, ${lines.length - unmatched} with a scene.${unmatched ? ` ${unmatched} need a scene: pick one yourself.` : ""}${noSuggestions ? ` The AI suggested no usable scene for ${noSuggestions} line${noSuggestions === 1 ? "" : "s"}.` : ""}${spread}`,
  };
}

/* ------------------------------------------- visual check (script mode) */

const CHECK_BATCH = 6; // lines per AI call (each call counts against Gemini's free daily request limit)
const CHECK_CANDIDATES = 3; // scenes looked at per line
const CHECK_STEP = 1.5; // about one frame per this many seconds of scene
const CHECK_MAX_FRAMES = 6;

const CHECK_SYSTEM = `You are a film editor choosing the exact shot for each line of a narrated video.
For each LINE you see still frames from up to ${CHECK_CANDIDATES} candidate clips, lettered A, B, C. Each frame is labelled with its time in seconds from the clip's start.
For each line:
- "subject": first, in 3–8 words, what the line is about and what a viewer should see. Read idioms and figures of speech by their meaning, never word by word: "drop a joke" = telling a joke (in a chat), "your brain attacks you" = anxious overthinking, "regret being born" = intense embarrassment.
- "shows": then, in 5–12 words, what the picked candidate's frames visibly show (people, action, objects, place). Describe the pictures, not the line.
- "pick": the candidate whose pictures best show the subject (the action, reaction, emotion, setting or mood). A literal match is best; a clear emotional match is fine.
- "rank": all shown candidate letters from best to worst, so a candidate already assigned elsewhere can be skipped without losing the next-best choice.
- "start": the time in seconds where the best moment begins. The narrator needs the stated number of seconds, so the piece shown runs from start to start + that length.
- "fit", rated strictly against the line's subject (what or who the line is about, e.g. a phone, a waiter, a person lying in bed, a brain):
  "good" = that subject or action is clearly visible;
  "loose" = the subject isn't shown, but the setting, action or emotion clearly matches (e.g. a worried face for a line about worrying);
  "poor" = the subject isn't shown and the pictures are unrelated, generic or contradict the line (e.g. random people laughing, talking or posing for a line about texting). Being the best of weak candidates does not make a clip good.
  A different activity with a shared word is "poor", not a match: reading a book or a passport for "reading messages", taking clothes off for "dropping a joke", police for "walking down the street". Compare "subject" with "shows": if they describe different things, the fit is "poor".
  Viewers notice when pictures don't match the words, so don't round up: if unsure between two ratings, give the lower one.
A candidate marked "already in the creator's Assets" is a file the creator has: when it shows the subject as well as another candidate does, pick it.
Judge only what is visible. Never identify real people, actors or films.
Return JSON only, with the fields in this order: {"lines":[{"line":<number>,"subject":"…","shows":"…","pick":"A","rank":["A","B","C"],"start":<seconds>,"fit":"poor"}]}`;

/**
 * Looks at real frames of each line's chosen scene and its alternatives (same video when mixing, so the
 * spread stays even), lets the AI pick the best one and the second where the moment starts, and rates the fit.
 * Keeps what was checked if the AI stops part-way.
 */
/** `skip`: true = lines that have a rating; a set = those line ids (already done by an interrupted check). */
async function checkClips(projectId: string, cut: StoryCut, input: StoryCutLine[], progress: (m: string) => void, onBatch?: (lines: StoryCutLine[], checkedIds: ID[]) => Promise<void>, skip: boolean | Set<ID> = false, signal?: AbortSignal, editPrompt = "", includeAllOptions = false): Promise<{ lines: StoryCutLine[]; notes: string; checkedIds: ID[]; stopped: string }> {
  const lines = input.map(l => ({ ...l, options: [...l.options] }));
  const segById = new Map(cut.segments.map(s => [s.id, s]));
  const skipped = (l: StoryCutLine) => skip === true ? !!l.fit : skip instanceof Set && skip.has(l.id);
  const todo = lines.filter(l => l.sceneId && segById.has(l.sceneId) && l.text.trim() && !skipped(l));
  const checkedIds: ID[] = skip instanceof Set ? [...skip] : [];
  if (!todo.length) bad("No line has a clip to check yet. Find clips for your script first.");
  const mix = mixing(cut);
  // Clips the creator put on a line themselves are only rated: never switched, and their start stays.
  const ownAssets = new Set((await readProject(projectId)).assets.filter(a => a.tags.includes("own-clip")).map(a => a.id));
  const files = new Map<ID, { path: string; still: boolean }>();
  const fileFor = async (assetId: ID) => {
    if (!files.has(assetId)) {
      const f = await findFile(projectId, assetId);
      if (!f) bad("A footage file is missing from the project.");
      files.set(assetId, { path: f!.filePath, still: f!.mimeType.startsWith("image/") });
    }
    return files.get(assetId)!;
  };
  const dir = path.join(projectCacheDir(projectId), "check", randomUUID());
  await fs.mkdir(dir, { recursive: true });
  const fits = { good: 0, loose: 0, poor: 0 };
  let checked = 0, switched = 0, stopped = "";
  try {
    for (let b = 0; b * CHECK_BATCH < todo.length; b++) {
      throwIfAborted(signal);
      const batch = todo.slice(b * CHECK_BATCH, (b + 1) * CHECK_BATCH);
      progress(`Looking closely at the clips for lines ${b * CHECK_BATCH + 1}–${b * CHECK_BATCH + batch.length} of ${todo.length}…`);
      const images: { mimeType: string; data: string }[] = [];
      const text: string[] = [];
      const candidates: StoryCutSegment[][] = [];
      for (const [k, l] of batch.entries()) {
        const chosen = segById.get(l.sceneId!)!;
        const others = ownAssets.has(chosen.assetId) ? [] : l.options.map(o => segById.get(o))
          .filter((s): s is StoryCutSegment => !!s && s.id !== chosen.id && (includeAllOptions || !mix || s.assetId === chosen.assetId));
        const list = [chosen, ...others].slice(0, CHECK_CANDIDATES);
        candidates.push(list);
        text.push(`LINE ${k + 1} (the narrator needs ${Math.max(2, speakSeconds(l.text, cut.voice.speed)).toFixed(1)} s): "${l.text.trim()}"`);
        for (const [c, s] of list.entries()) {
          throwIfAborted(signal);
          const len = segmentLength(s);
          const count = Math.min(CHECK_MAX_FRAMES, Math.max(2, Math.round(len / CHECK_STEP)));
          const src = await fileFor(s.assetId);
          // A picture (AI or stock photo) is one frame: its thumbnail.
          const thumb = src.still && s.frames[0] ? framePath(projectId, s.frames[0]) : null;
          let still: string | null = thumb && existsSync(thumb) ? thumb : null;
          if (src.still && !still) { // the creator's own picture has no thumbnail: send a small copy
            still = path.join(dir, `${b}-${k}-${c}-still.jpg`);
            await shrinkImage(src.path, still, 640, signal);
          }
          const frames = src.still
            ? (still ? [{ path: still, time: 0 }] : [])
            : await extractFramesEvery(src.path, s.start, len, count, dir, `${b}-${k}-${c}`, signal);
          const first = images.length + 1;
          for (const fr of frames) images.push({ mimeType: "image/jpeg", data: (await fs.readFile(fr.path)).toString("base64") });
          const mine = cut.mode === "stock" && c > 0 ? ", already in the creator's Assets" : "";
          text.push(`  ${String.fromCharCode(65 + c)} (clip ${len.toFixed(1)} s long${mine}): ${frames.map((fr, i) => `image ${first + i} at ${fr.time.toFixed(1)} s`).join(", ") || "no frames"}`);
        }
      }
      const direction = editPrompt.trim() ? `\nEDITOR'S DIRECTION (use this to guide the visual choice, while still selecting only among the shown clips):\n${editPrompt.trim()}\n` : "";
      // Room for the model's hidden thinking, which counts against the limit (2,048 cut answers off mid-JSON).
      // A broken answer is asked for once more before the check stops.
      let data: Record<string, unknown> = {};
      for (let attempt = 0; ; attempt++) {
        try {
          const r = await chat({
            system: CHECK_SYSTEM, json: true, maxTokens: 8192, onRetry: progress, signal, judge: true,
            messages: [{ role: "user", content: `The images below are in order.${direction}\n${text.join("\n")}\n\nAnswer for lines 1–${batch.length}.`, images }],
          });
          data = parseJsonObject(r.text);
          break;
        } catch (e) {
          const broken = e instanceof ProviderError && /valid JSON|cut off/.test(e.message);
          if (!broken || attempt >= 1) throw e;
          progress("The AI's answer was broken; asking again…");
        }
      }
      const answers = Array.isArray(data.lines) ? data.lines as { line?: unknown; pick?: unknown; rank?: unknown; start?: unknown; fit?: unknown; subject?: unknown; shows?: unknown }[] : [];
      const answeredIds = new Set(answers.flatMap(a => {
        const line = batch[sceneNumber(a.line) - 1];
        return line ? [line.id] : [];
      }));
      const batchIds = new Set(batch.map(l => l.id));
      const taken = new Set(lines.filter(l => l.sceneId && (!batchIds.has(l.id) || !answeredIds.has(l.id))).map(l => l.sceneId!));
      for (const a of answers) {
        const k = sceneNumber(a.line) - 1;
        const l = batch[k];
        if (!l) continue;
        const rank = Array.isArray(a.rank) ? a.rank.filter((letter): letter is string => typeof letter === "string") : [];
        const letters = [...rank, ...(typeof a.pick === "string" ? [a.pick] : []), ...candidates[k].map((_, i) => String.fromCharCode(65 + i))];
        const indexes = [...new Set(letters.map(letter => letter.trim().toUpperCase().charCodeAt(0) - 65))]
          .filter(i => Number.isInteger(i) && i >= 0 && i < candidates[k].length);
        const ranked = indexes.map(i => candidates[k][i]);
        const s = ranked.find(candidate => !taken.has(candidate.id)) ?? ranked.find(candidate => candidate.id === l.sceneId) ?? candidates[k][0];
        taken.add(s.id);
        const start = Number(a.start);
        if (s.id !== l.sceneId) {
          l.options = [...new Set([s.id, l.sceneId!, ...l.options])].slice(0, 5);
          l.sceneId = s.id;
          switched++;
        }
        if (!ownAssets.has(s.assetId)) l.offset = linePiece(isFinite(start) ? start : 0, segmentLength(s), l.text, cut.voice.speed).from;
        l.fit = a.fit === "good" || a.fit === "loose" || a.fit === "poor" ? a.fit : "";
        const subject = typeof a.subject === "string" ? a.subject.trim().slice(0, 120) : "";
        const shows = typeof a.shows === "string" ? a.shows.trim().slice(0, 160) : "";
        // A "good" without saying what the clip shows wasn't really looked at: count it as loose.
        if (l.fit === "good" && !shows) l.fit = "loose";
        if (l.fit && (subject || shows)) l.fitNote = `Line: ${subject || "?"} · Clip: ${shows || "?"}`;
        else delete l.fitNote;
        if (l.fit) fits[l.fit]++;
        checked++;
        checkedIds.push(l.id);
      }
      await onBatch?.(lines, checkedIds);
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    if (!checked) throw e;
    stopped = ` Stopped after ${checked} of ${todo.length} lines (${e instanceof Error ? e.message : String(e)}); run “Check clips” again to finish.`;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return {
    lines,
    checkedIds,
    stopped: stopped.trim(),
    notes: `Looked at the frames of ${checked} clips: ${fits.good} fit well, ${fits.loose} loosely, ${fits.poor} poorly${fits.poor ? " (marked “poor fit”: choose another scene for those)" : ""}.`
      + `${switched ? ` Switched ${switched} to a better suggestion.` : ""} Each clip now starts at its best moment.${stopped}`,
  };
}

/**
 * `resume`: continue an interrupted check. With `done` (the line ids the interrupted check finished) only the
 * others are checked again, even if they carry older ratings; without it, only lines that have no rating.
 */
async function runCheck(projectId: string, cut: StoryCut, job: StoryJob, resume: boolean, done: ID[] | undefined, recheckAll: boolean, progress: (m: string) => void, signal: AbortSignal) {
  throwIfAborted(signal);
  // Skipped: lines an interrupted check already finished, and (unless every line is wanted) lines with a rating.
  const skip: boolean | Set<ID> = resume && !done ? true
    : new Set([...(done ?? []), ...(recheckAll ? [] : cut.lines.filter(l => l.fit).map(l => l.id))]);
  const open = cut.lines.filter(l => l.sceneId && l.text.trim() && !(skip === true ? l.fit : skip.has(l.id)));
  if (!open.length) {
    await patch(projectId, job.id, { status: "succeeded", notes: resume || recheckAll ? "Every clip was already checked." : "Every line already has a rating. Tick “Re-check all lines” to check them all again.", finishedAt: nowIso() });
    return;
  }
  progress(`Checking ${open.length} of ${cut.lines.length} lines${recheckAll ? "" : " (the ones without a rating)"}…`);
  const r = await checkClips(projectId, cut, cut.lines, progress, (l, ids) => patch(projectId, job.id, { lines: l, checkedIds: ids }), skip, signal);
  throwIfAborted(signal);
  // Stopped part-way: failed (with the finished lines kept), so the UI offers Resume for the rest.
  await patch(projectId, job.id, {
    status: r.stopped ? "failed" : "succeeded", lines: r.lines, checkedIds: r.checkedIds, notes: r.notes,
    ...(r.stopped ? { error: `${r.stopped.replace(/run “Check clips” again to finish\.$/, "")} Press Resume to check the rest.` } : {}), finishedAt: nowIso(),
  });
}

/* ----------------------------------------------------------- stock mode */

interface OnlinePart { lines: StoryCutLine[]; segments: StoryCutSegment[]; assets: Asset[]; notes: string; complete?: boolean }

/** Lines changed by a weak-line step replace theirs; its new clips are added. */
function mergeOnline(base: OnlinePart, part: OnlinePart, notes: string): OnlinePart {
  const changed = new Map(part.lines.map(l => [l.id, l]));
  return {
    lines: base.lines.map(l => changed.get(l.id) ?? l),
    segments: [...base.segments, ...part.segments.filter(s => !base.segments.some(b => b.id === s.id))],
    assets: [...base.assets, ...part.assets.filter(a => !base.assets.some(b => b.id === a.id))],
    notes,
  };
}

/**
 * Stock mode ("My script + clips from the internet"): a clip per line from
 * - "pixabay": Pixabay only (first result per line, no AI judging);
 * - "youtube": YouTube only (the AI picks the moment from each video's thumbnails);
 * - "mixed": Pixabay, then the AI checks those clips (6 lines per request) and lines rated poor, or with
 *   nothing found, get a YouTube clip. A failing YouTube step keeps the Pixabay results.
 * Partial results are saved as it goes.
 */
async function runOnline(projectId: string, cut: StoryCut, job: StoryJob, source: OnlineSource, ccOnly: boolean, progress: (m: string) => void, signal: AbortSignal) {
  let complete = false;
  const save = (r: OnlinePart) => { complete = r.complete === true; return patch(projectId, job.id, { lines: r.lines, segments: r.segments, assets: r.assets, notes: r.notes, linesComplete: complete }); };
  const finish = (r: OnlinePart) => patch(projectId, job.id, { status: "succeeded", lines: r.lines, segments: r.segments, assets: r.assets, notes: r.notes, finishedAt: nowIso() });

  if (source === "youtube") {
    const plan = await planScriptLines(cut, progress, signal);
    const base: OnlinePart = {
      lines: plan.lines.map(p => ({ id: randomUUID(), text: p.text, sceneId: null, options: [], offset: 0, fit: "" as const, query: p.query, stock: [] })),
      segments: [], assets: [], notes: `${plan.lines.length} lines planned from ${plan.by}.`,
    };
    await save(base);
    const yt = await youtubeClipsForLines(projectId, { ...cut, lines: base.lines, segments: [] }, base.lines.map(l => l.id), ccOnly, progress,
      part => save(mergeOnline(base, part, part.notes)), signal);
    await finish(mergeOnline(base, yt, `${base.notes} ${yt.notes}`));
    return;
  }

  let stock: OnlinePart;
  try {
    stock = await runStockSearch(projectId, cut, progress, save, signal);
  } catch (e) {
    // Lines finished so far are imported (the saved lines hold the whole script); the next run skips them.
    if (signal.aborted || !complete) throw e;
    throw new ProviderError(`${e instanceof Error ? e.message : String(e)}. The clips found so far are kept: press “Find clips again” to continue from there.`, 502);
  }
  if (source === "pixabay") { await finish(stock); return; }
  if (!activeLlm()) { await finish({ ...stock, notes: `${stock.notes} YouTube was skipped: it needs the AI (GEMINI_API_KEY).` }); return; }

  // Mixed: rate the Pixabay clips, then YouTube for the poor ones and lines with nothing.
  let base = stock;
  let checkNote = "";
  if (stock.lines.some(l => l.sceneId)) {
    progress("Checking the Pixabay clips with AI…");
    try {
      const c = await checkClips(projectId, { ...cut, lines: stock.lines, segments: stock.segments }, stock.lines, progress, l => save({ ...stock, lines: l }), false, signal);
      base = { ...stock, lines: c.lines };
      checkNote = ` ${c.notes}`;
    } catch (e) {
      if (signal.aborted) throw e;
      checkNote = ` The AI couldn't check the Pixabay clips (${e instanceof Error ? e.message.slice(0, 200) : String(e)}), so only lines with nothing found went to YouTube.`;
    }
    await save(base);
  }
  const weak = base.lines.filter(l => l.text.trim() && (!l.sceneId || l.fit === "poor")).map(l => l.id);
  if (!weak.length) { await finish({ ...base, notes: `${stock.notes}${checkNote} No line needed YouTube.` }); return; }
  progress(`Looking on YouTube for ${weak.length} line${weak.length === 1 ? "" : "s"} Pixabay couldn't show…`);
  try {
    const yt = await youtubeClipsForLines(projectId, { ...cut, lines: base.lines, segments: base.segments }, weak, ccOnly, progress,
      part => save(mergeOnline(base, part, part.notes)), signal);
    await finish(mergeOnline(base, yt, `${stock.notes}${checkNote} YouTube: ${yt.notes}`));
  } catch (e) {
    if (signal.aborted) throw e;
    await finish({ ...base, notes: `${stock.notes}${checkNote} The YouTube step failed (${e instanceof Error ? e.message.slice(0, 300) : String(e)}); the Pixabay clips are kept. Use “Find YouTube clips” on the weak lines to try again.` });
  }
}

async function loadLine(projectId: string, body: { cutId?: unknown; lineId?: unknown }) {
  const cut = await loadCut(projectId, String(body.cutId ?? ""));
  const line = cut.lines.find(l => l.id === body.lineId);
  if (!line) bad("Line not found. Wait for the project to save and try again.", 404);
  return { cut, line: line! };
}

/** Downloads another of a line's found clips. The client links it to the line. */
export async function stockSwap(projectId: string, body: { cutId?: unknown; lineId?: unknown; optionId?: unknown }) {
  const { line } = await loadLine(projectId, body);
  const option = line.stock.find(o => o.id === body.optionId);
  if (!option) bad("That clip is no longer in this line's results.", 404);
  return fetchStock(projectId, option!);
}

/** New search for one line (your own words). Returns options with thumbnails; nothing is downloaded yet. */
export async function stockSearchLine(projectId: string, body: { cutId?: unknown; lineId?: unknown; query?: unknown; kind?: unknown }) {
  const { cut, line } = await loadLine(projectId, body);
  const query = typeof body.query === "string" ? body.query.trim().slice(0, 100) : "";
  if (!query) bad("Type what you want to see.");
  const options = await searchStock(projectId, query, body.kind === "photo" ? "photo" : "video", secondsFor(line.text, cut.voice.speed), new Set());
  if (!options.length) bad(`Nothing found for “${query}”. Try simpler words.`, 404);
  return { options, query };
}

/* ------------------------------------------------- one-button script flow */

/**
 * What a "Find clips" run must scan. Everything on the first run or when asked; otherwise only videos
 * without scenes, ignoring a file added twice (it never gets scenes of its own, so it must not force a rescan).
 */
async function scanPlan(projectId: string, cut: StoryCut, rescan: boolean, signal?: AbortSignal): Promise<{ all: boolean; missing: StoryCut["sources"]; dropped: StoryCutSegment[] }> {
  if (rescan || !cut.segments.length) return { all: true, missing: [], dropped: [] };
  const sourceIds = new Set(cut.sources.map(s => s.assetId));
  // Scenes of removed source videos are dropped; stock clips, AI pictures and YouTube clips added for weak lines stay.
  const stockIds = new Set((await readProject(projectId)).assets.filter(a => ["stock", "ai-image", "online-clip", "own-clip"].some(t => a.tags.includes(t))).map(a => a.id));
  const dropped = cut.segments.filter(s => !sourceIds.has(s.assetId) && !stockIds.has(s.assetId));
  const keyOf = async (src: StoryCut["sources"][number]) => {
    const f = await findFile(projectId, src.assetId);
    if (!f) bad("A footage file is missing from the project.");
    return `${(await fs.stat(f!.filePath)).size}:${src.start ?? ""}:${src.end ?? ""}`;
  };
  const seen = new Set<string>();
  for (const src of cut.sources) {
    throwIfAborted(signal);
    if (cut.segments.some(s => s.assetId === src.assetId)) seen.add(await keyOf(src));
  }
  const missing: StoryCut["sources"] = [];
  for (const src of cut.sources) {
    throwIfAborted(signal);
    if (cut.segments.some(s => s.assetId === src.assetId)) continue;
    const key = await keyOf(src);
    if (!seen.has(key)) { seen.add(key); missing.push(src); }
  }
  return { all: false, missing, dropped };
}

/** Script mode in one go. Each step's result is saved on the job as it finishes, so a later failure keeps earlier work. */
async function runAuto(projectId: string, cut: StoryCut, job: StoryJob, sensitivity: number, rescan: boolean, progress: (m: string) => void, signal: AbortSignal) {
  const work: StoryCut = { ...cut, segments: cut.segments.map(s => ({ ...s })), cast: cut.cast.map(m => ({ ...m })) };
  const plan = await scanPlan(projectId, cut, rescan, signal);
  if (plan.all) {
    work.segments = await detectSegments(projectId, cut, sensitivity, m => progress(`Step 1 of 5 · ${m}`), cut.sources.length, signal);
    await patch(projectId, job.id, { segments: work.segments });
  } else if (plan.missing.length || plan.dropped.length) {
    // Keep the scenes (and descriptions) already found; scan only videos added since, and drop removed ones.
    const added = plan.missing.length
      ? await detectSegments(projectId, { ...cut, sources: plan.missing, segments: [] }, sensitivity, m => progress(`Step 1 of 5 · New video: ${m}`), cut.sources.length, signal)
      : [];
    for (const s of plan.dropped) for (const fr of s.frames) { const p = framePath(projectId, fr); if (p) await fs.rm(p, { force: true }); }
    const dropped = new Set(plan.dropped.map(s => s.id));
    work.segments = [...work.segments.filter(s => !dropped.has(s.id)), ...added];
    await patch(projectId, job.id, { segments: work.segments });
  }

  const d = await describeSegments(projectId, work.segments, false, m => progress(`Step 2 of 5 · Watching the film: ${m.replace(/^Looking at /, "")}`),
    desc => patch(projectId, job.id, { descriptions: desc }), signal);
  for (const s of work.segments) if (d.descriptions[s.id]) s.description = d.descriptions[s.id];
  if (!work.segments.some(s => s.description.trim())) bad("The AI couldn't describe any scene, so it can't match your script. Try again.", 502);

  let castNote = "";
  if (!work.cast.some(m => m.name.trim()) && !mixing(work)) { // when mixing videos, a fixed cast would pull every pick back to one film
    progress("Step 3 of 5 · Casting your characters…");
    const c = await castFor(work, m => progress(`Step 3 of 5 · ${m}`), signal);
    work.cast = c.cast;
    await patch(projectId, job.id, { cast: c.cast });
    castNote = ` Cast: ${c.cast.map(m => `${m.name} = ${m.look || "not in the footage"}`).join("; ")}.`;
  }

  progress("Step 4 of 5 · Picking a clip for each line of your script…");
  const m = await matchFor(work, msg => progress(`Step 4 of 5 · ${msg}`), signal);
  const matched = `${work.segments.length} scenes watched. ${m.notes}${castNote}`;
  await patch(projectId, job.id, { lines: m.lines, notes: matched });

  // Step 5: look at the real frames of each pick and pin the moment. If it fails, the matched lines still stand.
  let lines = m.lines, checkNote = "";
  try {
    const c = await checkClips(projectId, work, m.lines, msg => progress(`Step 5 of 5 · ${msg}`), l => patch(projectId, job.id, { lines: l }), false, signal);
    lines = c.lines;
    checkNote = ` ${c.notes}`;
  } catch (e) {
    if (signal.aborted) throw e;
    checkNote = ` The close look at each clip didn't finish (${e instanceof Error ? e.message : String(e)}); press “Check clips” to try again.`;
  }
  throwIfAborted(signal);
  await patch(projectId, job.id, { status: "succeeded", lines, finishedAt: nowIso(), notes: `${matched}${checkNote}` });
}

/* ---------------------------------------------------------------- render */

// Each clip = 150 ms lead-in + the (silence-trimmed) voice + a short tail, so lines follow each other with a
// natural ~0.4 s pause. Before, untrimmed Kokoro silence made it 1.3–1.7 s and the edit felt like it stopped.
const VOICE_PAD = 0.3; // seconds added to the voice length (includes the 150 ms start delay)

interface Clip { key: ID; assetId: ID; start: number; sceneLength: number; narration: string; fitToVoice: boolean; voiceRange?: { start: number; end: number } }

/** What gets rendered, in order. Story mode: the scenes; script mode: each line over its chosen scene. */
function clipsFor(cut: StoryCut): Clip[] {
  if (cut.mode !== "story") {
    const byId = new Map(cut.segments.map(s => [s.id, s]));
    return cut.lines.flatMap(l => {
      const s = l.sceneId ? byId.get(l.sceneId) : undefined;
      if (!s) return [];
      const from = linePiece(l.offset, segmentLength(s), l.text, cut.voice.speed).from; // start at the line's moment in the scene
      return [{ key: l.id, assetId: s.assetId, start: s.start + from, sceneLength: segmentLength(s) - from, narration: l.text.trim(), fitToVoice: true, voiceRange: l.voiceRange }];
    });
  }
  return cut.segments.filter(s => !s.skip).map(s => ({ key: s.id, assetId: s.assetId, start: s.start, sceneLength: segmentLength(s), narration: s.narration.trim(), fitToVoice: false }));
}

const MIN_CLIP = 1.2; // seconds; very short lines still show their picture for a moment

interface PreparedPart extends RenderPart { key: ID; assetId: ID; sourceDuration: number; voiceSeconds: number; narration: string }

/** One line's generated voice, cached by engine + voice + speed + text; returns the silence-trimmed copy the edit uses. */
async function ttsVoiceLine(cut: StoryCut, narration: string, voiceDir: string, progress: (m: string) => void, signal?: AbortSignal): Promise<{ file: string; seconds: number }> {
  const key = createHash("sha1").update(`${cut.voice.providerId}|${cut.voice.voice}|${cut.voice.speed}|${narration}`).digest("hex");
  const file = path.join(voiceDir, `${key}.wav`);
  if (!existsSync(file)) {
    const provider = audioProvider(cut.voice.providerId);
    if (!provider) bad("Voice engine not found.");
    const r = await provider!.generate({ text: narration, settings: { voice: cut.voice.voice, speed: cut.voice.speed } }, progress, signal);
    if (signal) throwIfAborted(signal);
    await fs.writeFile(file, r.data);
  } else {
    progress("reusing the earlier recording");
  }
  // The trimmed copy is what the render and Kdenlive use; the original stays as the cached recording.
  const trimmed = path.join(voiceDir, `${key}.trim.wav`);
  if (!existsSync(trimmed)) await fs.writeFile(trimmed, trimWavSilence(await fs.readFile(file)));
  const pcm = parseWav(await fs.readFile(trimmed));
  return { file: trimmed, seconds: pcm.data.length / (pcm.sampleRate * pcm.channels * 2) };
}

/** The voice of one line for previews: the same recording the edit uses (own voiceover part, or generated and cached). */
export async function lineVoiceFile(projectId: string, body: { cutId?: unknown; lineId?: unknown }, signal?: AbortSignal): Promise<string> {
  const { cut, line } = await loadLine(projectId, body);
  const narration = line.text.trim();
  if (!narration) bad("This line has no text.");
  const voiceDir = path.join(projectCacheDir(projectId), "voice");
  await fs.mkdir(voiceDir, { recursive: true });
  if (cut.voiceoverId && cut.mode !== "story") {
    if (!line.voiceRange) bad("This line isn't matched to your voiceover yet. In the Voice step, press “Match to lines”.");
    return (await ownVoiceLine(projectId, cut.voiceoverId, line.voiceRange!, voiceDir, signal)).file;
  }
  return (await ttsVoiceLine(cut, narration, voiceDir, () => {}, signal)).file;
}

/** Records (or reuses) each line's voice and works out every clip's place and length: shared by the render and the Kdenlive export. */
async function prepareEdit(projectId: string, cut: StoryCut, progress: (m: string) => void, signal: AbortSignal, includeVoice = true): Promise<{ parts: PreparedPart[]; extended: number }> {
  const segs = clipsFor(cut);
  const voiced = includeVoice ? segs.filter(s => s.narration) : [];
  const voiceDir = path.join(projectCacheDir(projectId), "voice");
  await fs.mkdir(voiceDir, { recursive: true });
  const voiceFor = new Map<ID, { file: string; seconds: number }>();
  /** Own voiceover: each line's whole part of the recording (its words plus the pause after), so the edit keeps the
   *  creator's pacing (with only voice + VOICE_PAD, a 3:17 recording became a 3:05 edit). */
  const spanFor = new Map<ID, number>();

  // Own voiceover: never mixed with a generated voice. Not matched yet → match it now; partly matched → ask.
  const own = includeVoice && cut.voiceoverId && cut.mode !== "story" ? cut.voiceoverId : null;
  if (own && voiced.length) {
    let ranges = new Map(voiced.filter(s => s.voiceRange).map(s => [s.key, s.voiceRange!]));
    if (!ranges.size) {
      progress("Matching your voiceover to the lines…");
      // Every spoken line is in the recording, including lines that have no clip yet.
      const split = await splitVoiceover(projectId, { assetId: own, lines: cut.lines.filter(l => l.text.trim()).map(l => ({ id: l.id, text: l.text })) }, signal);
      ranges = new Map(split.ranges.map(r => [r.lineId, { start: r.start, end: r.end }]));
    }
    const missing = voiced.findIndex(s => !ranges.has(s.key));
    if (missing >= 0) bad(`Line ${missing + 1} (“${voiced[missing].narration.slice(0, 60)}”) has no part of your voiceover. In the Voice step, press “Match to lines” again (or record that line and upload the voiceover again).`);
    for (const [i, s] of voiced.entries()) {
      throwIfAborted(signal);
      progress(`Voice ${i + 1} of ${voiced.length}: your recording`);
      const range = ranges.get(s.key)!;
      voiceFor.set(s.key, await ownVoiceLine(projectId, own, range, voiceDir, signal));
      spanFor.set(s.key, Math.max(0, range.end - range.start));
    }
  }

  for (const [i, s] of (own ? [] : voiced).entries()) {
    throwIfAborted(signal);
    voiceFor.set(s.key, await ttsVoiceLine(cut, s.narration, voiceDir, m => progress(`Voice ${i + 1} of ${voiced.length}: ${m}`), signal));
  }

  progress("Preparing the edit…");
  const probes = new Map<ID, { file: string; still: boolean; info: Probe }>();
  const parts: PreparedPart[] = [];
  let extended = 0;
  for (const s of segs) {
    throwIfAborted(signal);
    if (!probes.has(s.assetId)) {
      const f = await findFile(projectId, s.assetId);
      if (!f) bad("A footage file is missing from the project.");
      const still = f!.mimeType.startsWith("image/");
      probes.set(s.assetId, { file: f!.filePath, still, info: still ? { duration: 0, hasAudio: false, width: 0, height: 0 } : await probe(f!.filePath, signal) });
    }
    const src = probes.get(s.assetId)!;
    const v = voiceFor.get(s.key);
    const scene = s.sceneLength;
    const estimatedVoiceSeconds = speakSeconds(s.narration, cut.voice.speed);
    // Script mode follows the voice (the scene is trimmed or runs on); story mode keeps whole scenes.
    const duration = s.fitToVoice
      ? (v ? Math.max(MIN_CLIP, v.seconds + VOICE_PAD, spanFor.get(s.key) ?? 0) : includeVoice ? scene : Math.max(MIN_CLIP, estimatedVoiceSeconds))
      : Math.max(scene, v ? v.seconds + VOICE_PAD : includeVoice ? 0 : estimatedVoiceSeconds);
    if (duration > scene + 0.05) extended++;
    parts.push({
      key: s.key, assetId: s.assetId, file: src.file, start: s.start, duration, hasAudio: src.info.hasAudio, voiceFile: v?.file ?? null, still: src.still,
      sourceDuration: src.info.duration, voiceSeconds: v?.seconds ?? 0, narration: s.narration,
    });
  }
  return { parts, extended };
}

async function runRender(projectId: string, cut: StoryCut, job: StoryJob, progress: (m: string) => void, signal: AbortSignal) {
  const { parts, extended } = await prepareEdit(projectId, cut, progress, signal);
  const workDir = path.join(projectCacheDir(projectId), `render-${job.id}`);
  const out = path.join(workDir, "out.mp4");
  try {
    await renderParts(parts, cut.filmVolume, workDir, out, (frac, m) => progress(`${m} ${Math.round(frac * 100)}%`), signal);
    throwIfAborted(signal);
    const total = parts.reduce((n, p) => n + p.duration, 0);
    const output = await saveGeneratedFileFromPath(projectId, out, "video/mp4", cut.title.trim() || "Story cut");
    output.notes = `Story cut “${cut.title}”: ${parts.length} scenes, ${Math.round(total)} s. Voice: ${cut.voiceoverId ? "your own recording" : `${cut.voice.voice} (${cut.voice.providerId})`}.`;
    await patch(projectId, job.id, {
      status: "succeeded", output, finishedAt: nowIso(),
      notes: `${Math.floor(total / 60)}:${String(Math.round(total % 60)).padStart(2, "0")} long, ${parts.length} scenes.${extended ? ` ${extended} scene${extended > 1 ? "s were" : " was"} lengthened to fit the narration (the footage continues past the cut).` : ""}`,
    });
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

/* --------------------------------------------------------------- Kdenlive */

/** Folder of a cut's Kdenlive export: data/projects/<id>/kdenlive/<cut id>/ (kept; not a cache). */
export function kdenliveDir(projectId: string, cutId: string): string {
  if (!isValidId(cutId)) bad("Invalid story cut id.");
  return path.join(path.dirname(projectCacheDir(projectId)), "kdenlive", cutId);
}

/** Captions on the Kdenlive overlay track: Fredoka (SIL Open Font License), shipped in assets/fonts. */
const CAPTION_FONT = path.join(process.cwd(), "assets", "fonts", "Fredoka.ttf");
/** Music files are levelled to this loudness before a cue's volumeDb applies (narration sits near -20 LUFS). */
const MUSIC_REF_LUFS = -14;

const KDENLIVE_PLAN_SYSTEM = `You are an assistant editor converting a creator's edit blueprint into a simple Kdenlive timeline.
Keep the script line order, clip lengths and narration timing unchanged. Do not fetch or invent audio. Select audio only from the provided asset IDs; you are text-only and must never claim to have heard a file. If local audio-content analysis is enabled, a separate local model will compare actual audio samples against your descriptions and may replace your provisional asset choices. In that case, do not report a cue missing just because filenames, tags or notes do not identify it. Otherwise, use names, tags and notes to select audio, and if no asset fits a requested sound, leave that cue out and report it in "missing". Each audio candidate has a "kind" ("music" for full tracks, "sound effect" for short files) and its length in "durationSec": pick music only from music files and effects only from sound-effect files.
When the blueprint asks for automatic sound design, infer useful music and the sound effects that naturally fit the script and pacing; do not require the creator to list every cue. Keep comedy warm and subtle, avoid startling or ominous effects, and do not add an SFX to every line. Turn music instructions into one or more non-overlapping or crossfading timeline ranges in seconds. For every music cue, give a concise description of the wanted sound (e.g. "playful lo-fi funk instrumental beat") in "description". Use the requested dB level. volumeDb is relative to a track levelled to -14 LUFS (the app measures and levels every file), so the same number sounds equally loud on any file; under narration use -30 to -26 dB (default -28). Music start/end times are approximate against the supplied line timing.
For every SFX cue, give a concise description of the audible event (e.g. "subtle clock ticking") in "description". Place SFX at the start of the exact spoken phrase in the supplied line. A sound ends with its line; give "durationSec" (0.3–8) only when it should run longer or stop sooner (e.g. ticking across two lines). Use its exact lineId and a short exact phrase from that line. Place text cues at their spoken phrase too: each is a caption of the narration's own words (never invented labels; a short punchline, or the whole line phrase by phrase, up to 6 words per cue) that pops in on its phrase and lasts until the next caption on its line or the line's end; "style" is "glow" (default) or "neon" (a neon sign, for a rare special moment).
Karaoke highlights one word at a time with approximate timing, not speech alignment.
Transitions: "transition" is the default at every cut: "crossfade" (0.4 s dissolve; use it unless the blueprint asks otherwise), "cut" (hard cut), "dip-to-black", "wipe-left", "wipe-right", "wipe-up", "wipe-down", "circle" (iris) or "clock" (0.6 s wipes). Override single cuts in "shots" with "transitionIn" (the transition into that line's clip). Use wipes sparingly, for section or topic changes; cuts for fast punchy beats; dip-to-black for a big time jump. The video always ends with a short fade to black unless the default transition is "cut".
Motion: "motion" "auto" gives every clip a slow camera move in a varied rotation (zooms and pans), "none" keeps clips still. Use "auto" unless the blueprint asks for static shots. "motionStrength": "subtle" (6%, default), "medium" (12%) or "strong" (20%). Override single clips in "shots" with "move": "zoom-in" (pushes in: emphasis, tension, a reveal), "zoom-out" (pulls back: context, endings), "pan-left", "pan-right", "pan-up", "pan-down" (travel across wide scenes, landscapes, groups) or "none", and "strength" ("subtle", "medium" or "strong") when that clip's move should be stronger or softer than "motionStrength". Only list lines in "shots" that need an override; leave it empty when the defaults fit.
Pauses: "beats" lets the edit breathe after a punchline, a reveal or a section change: {"afterLineId","seconds" (0.4–4),"screen": "hold" (the line's picture stays on after the voice) or "blank" (a dark screen), optional "text" (a few of the narration's own words, never new labels), optional "style", optional "sound" {"assetId","description","volumeDb"} (a sound-effect file: crickets for an awkward silence, a sigh, a rimshot)}. Use them sparingly (one every 20–40 s), never in the middle of a sentence.
If the narration feels rushed, "pauses" {"sentenceSec" (0–1.5: silence cut into the creator's own voiceover between sentences of a line), "lineSec" (0–1.5: added after every line)} slows it down. A music cue may start part-way into its file with "fromSec" (e.g. a dramatic track at its climax). Sound cues may use "at": "after" to land right after the phrase (a rimshot after the punchline).
If the blueprint asks for the same sound in several places, give each cue its own description words only if it should sound different; repeated cues get different files when the library has more than one fitting file.
Every music cue must fit within durationSec: 0 <= startSec < endSec <= durationSec, volumeDb from -48 to 0, and fadeInSec/fadeOutSec from 0 to 8.
Return JSON only: {"music":[{"assetId":"id","description":"playful lo-fi funk instrumental beat","startSec":0,"endSec":20,"volumeDb":-26,"fadeInSec":1,"fadeOutSec":1}],"soundEffects":[{"assetId":"id","description":"subtle clock ticking","lineId":"line-id","phrase":"thirty seconds","volumeDb":-18}],"textCues":[{"lineId":"line-id","phrase":"overthinking","text":"Overthinking.","durationSec":2,"style":"glow"}],"karaoke":false,"transition":"crossfade","motion":"auto","motionStrength":"subtle","shots":[{"lineId":"line-id","transitionIn":"wipe-left","move":"zoom-in","strength":"strong"}],"beats":[{"afterLineId":"line-id","seconds":1.2,"screen":"hold","sound":{"assetId":"id","description":"crickets","volumeDb":-20}}],"missing":[{"description":"No matching clock-tick sound was in the library."}]}. All cue lists must be arrays; use missing objects with a short description.`;

/** A finished job's plan made safe for the cut as it is now: cues on removed lines, or whose phrase is no longer in the
 *  line's text, are dropped (music is timed in seconds and kept). */
function reusablePlan(plan: Record<string, unknown>, cut: StoryCut): Record<string, unknown> {
  const text = new Map(cut.lines.map(l => [l.id, l.text]));
  const rows = (v: unknown) => (Array.isArray(v) ? v.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && !Array.isArray(r)) : []);
  const fits = (r: Record<string, unknown>) => typeof r.lineId === "string" && text.has(r.lineId) && (typeof r.phrase !== "string" || phraseWordIndex(text.get(r.lineId)!, r.phrase) >= 0);
  return {
    ...plan,
    soundEffects: rows(plan.soundEffects).filter(fits),
    textCues: rows(plan.textCues).filter(fits),
    shots: rows(plan.shots).filter(r => typeof r.lineId === "string" && text.has(r.lineId)),
  };
}

/** One phrase for the job notes: default transition, motion and how many single shots differ. */
function describeLook(plan: KdenliveEditPlan): string {
  const t = plan.transition;
  const transition = t === "crossfade" ? "0.4 s crossfades" : t === "cut" ? "clean cuts" : t === "dip-to-black" ? "dips to black" : `${t} wipes`;
  const motion = plan.motion === "auto" ? `${plan.motionStrength ?? "subtle"} camera moves on every clip` : "no camera moves";
  const overrides = plan.shots?.length ?? 0;
  return `${transition} between clips, ${motion}${overrides ? `, ${overrides} shot${overrides === 1 ? "" : "s"} styled individually` : ""}`;
}

function phraseWordIndex(text: string, phrase: string): number {
  const words = (value: string) => value.toLocaleLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];
  const haystack = words(text);
  const needle = words(phrase);
  if (!needle.length) return -1;
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    if (needle.every((word, j) => word === haystack[i + j])) return i;
  }
  return -1;
}

async function createKdenliveEditPlan(
  projectId: string,
  cut: StoryCut,
  job: StoryJob,
  parts: PreparedPart[],
  progress: (message: string) => void,
  signal: AbortSignal,
  savedDrafts: KdenliveBlueprintDraft[] = [],
): Promise<{ plan: KdenliveEditPlan; music: KdenliveAudioCue[]; effects: KdenliveAudioCue[]; text: KdenliveOverlayCue[]; captions: { text: string; style: "glow" | "neon"; centerY: number }[]; provider: string; missing: string[]; adjustments: string[]; picks: string[]; analyzedAudioCount: number }> {
  const project = await readProject(projectId);
  const choice = job.musicChoice ?? "auto";
  const requested = new Set(job.musicCandidates ?? []);
  // Generated audio is narration made in this app (voice samples, voiceovers), and an uploaded voiceover is the
  // creator's own narration: never music or an effect, unless the user picked that file on purpose.
  const narration = (asset: Asset) => asset.tags.includes("generated") || asset.tags.includes("voiceover") || asset.id === cut.voiceoverId;
  const assets = project.assets.filter(asset => asset.kind === "audio"
    && (choice !== "selected" || requested.has(asset.id))
    && (!narration(asset) || requested.has(asset.id) || choice === asset.id));
  if (choice === "auto" && assets.length > 80) {
    bad("There are more than 80 audio files in this project. Choose a smaller candidate set for AI matching.", 400);
  }
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const paths = new Map<ID, string>();
  const getPath = async (id: ID) => {
    if (!paths.has(id)) {
      const file = await findFile(projectId, id);
      if (!file) bad(`The selected audio file “${byId.get(id)?.name ?? id}” is missing from the project.`, 404);
      paths.set(id, file!.filePath);
    }
    return paths.get(id)!;
  };
  const durationCache = new Map<ID, number>();
  const getDuration = async (id: ID) => {
    if (!durationCache.has(id)) durationCache.set(id, await probeAudioDuration(await getPath(id), signal));
    return durationCache.get(id)!;
  };
  progress(`Reading the lengths of ${assets.length} audio file${assets.length === 1 ? "" : "s"}…`);
  const available: { asset: (typeof assets)[number]; kind: AudioCueKind; description: Record<string, unknown> }[] = [];
  for (const asset of assets) {
    throwIfAborted(signal);
    const durationSec = await getDuration(asset.id);
    const kind = fileKind(durationSec, asset.tags);
    available.push({
      asset,
      kind,
      description: {
        id: asset.id,
        name: asset.name.slice(0, 120),
        kind,
        durationSec: Math.round(durationSec * 10) / 10,
        tags: asset.tags.slice(0, 20).map(tag => tag.slice(0, 60)),
        notes: asset.notes.slice(0, 240),
      },
    });
  }
  // Music comes from music-length files and effects from short ones (a "music"/"sfx" tag overrides the length).
  // If a group is empty (e.g. only effects were selected), all candidates are allowed rather than none.
  const ofKind = (kind: AudioCueKind) => {
    const ids = available.filter(item => item.kind === kind).map(item => item.asset.id);
    return ids.length ? ids : available.map(item => item.asset.id);
  };
  const allowedMusic = choice === "none" ? new Set<ID>()
    : choice !== "auto" && choice !== "selected" ? new Set([choice])
      : new Set(ofKind("music"));
  const allowedEffects = new Set(ofKind("sound effect"));
  const timeline: { lineId: ID; text: string; startSec: number; endSec: number; voiceSec: number }[] = [];
  const lineStarts = new Map<ID, number>();
  let total = 0;
  /** Where every line sits on the timeline (again after pauses are added). */
  const layout = () => {
    timeline.length = 0;
    lineStarts.clear();
    total = 0;
    for (const part of parts) {
      lineStarts.set(part.key, total);
      timeline.push({
        lineId: part.key,
        text: part.narration,
        startSec: Number(total.toFixed(2)),
        endSec: Number((total + part.duration).toFixed(2)),
        voiceSec: Number((part.voiceSeconds || speakSeconds(part.narration, cut.voice.speed)).toFixed(2)),
      });
      total += part.duration;
    }
  };
  layout();
  const prompt = {
    blueprint: job.editPrompt ?? "",
    durationSec: Number(total.toFixed(2)),
    lines: timeline,
    audioCandidates: available.map(item => item.description),
    localAudioContentAnalysis: job.analyzeAudio === true,
    musicSelection: choice === "none" ? "No background music; SFX may still be selected."
      : choice === "selected" ? "Choose music and SFX only from the user-selected audio files."
        : allowedMusic.size === 1 ? `Use ${choice} for music where suitable; SFX may use any listed audio file.`
          : "Choose the best matching music and sound effects from the listed files.",
  };
  const blueprintKey = createHash("sha256").update(`${KDENLIVE_PLAN_SYSTEM}\0${JSON.stringify(prompt)}`).digest("hex");
  let data: Record<string, unknown>;
  let provider: string;
  const savedDraft = [job.blueprintDraft, ...savedDrafts].find(draft => draft?.key === blueprintKey);
  if (job.readyPlan) {
    progress(job.reusedPlanFrom ? "Reusing the last edit plan (no text AI call)…" : "Using the ready-made edit plan (no text AI call)…");
    data = job.readyPlan;
    provider = job.reusedPlanFrom ? `the last edit plan (${job.reusedPlanFrom.slice(0, 16).replace("T", " ")} UTC; tick “Plan again with AI” for a new one)` : "a ready-made plan";
  } else if (savedDraft?.key === blueprintKey && typeof savedDraft.provider === "string"
    && savedDraft.response && typeof savedDraft.response === "object" && !Array.isArray(savedDraft.response)) {
    progress("Nothing the edit plan depends on has changed; reusing the saved AI plan…");
    data = savedDraft.response;
    provider = savedDraft.provider;
  } else {
    progress("Planning the blueprint and matching your audio library…");
    // judge: when the main model is busy, rotate through the other full Flash models (never "lite": the plan
    // decides every sound and transition). 8192 tokens: hidden thinking counts against the limit.
    const response = await chat({
      system: KDENLIVE_PLAN_SYSTEM,
      json: true,
      judge: true,
      maxTokens: 8192,
      onRetry: progress,
      signal,
      messages: [{ role: "user", content: JSON.stringify(prompt) }],
    });
    data = parseJsonObject(response.text);
    provider = response.provider;
  }
  progress("Validating edit cues before local audio analysis…");
  const asArray = (value: unknown, name: string, max: number): Record<string, unknown>[] => {
    if (!Array.isArray(value) || value.length > max || value.some(item => !item || typeof item !== "object" || Array.isArray(item))) {
      bad(`The AI edit plan returned an invalid ${name} list. Try again.`, 502);
    }
    return value as Record<string, unknown>[];
  };
  const musicRows = asArray(data.music, "music", 12);
  const effectRows = asArray(data.soundEffects, "soundEffects", 90);
  const textRows = asArray(data.textCues, "textCues", 200);
  const missingRows = asArray(data.missing, "missing", 30);
  const karaoke = typeof data.karaoke === "boolean" ? data.karaoke : null;
  if (karaoke === null) throw new ProviderError("The AI edit plan returned an invalid karaoke setting. Try again.", 502);
  // Style choices are forgiving: an unknown value falls back to the default (and is noted) instead of failing the job.
  const styleNotes: string[] = [];
  const pick = <T extends string>(list: readonly T[], value: unknown, fallback: T, label: string): T => {
    if (value === undefined || value === null || value === "") return fallback;
    if (typeof value === "string" && (list as readonly string[]).includes(value)) return value as T;
    styleNotes.push(`unknown ${label} “${String(value).slice(0, 30)}” replaced with ${fallback}`);
    return fallback;
  };
  const transition = pick<TransitionStyle>(TRANSITION_STYLES, data.transition, "crossfade", "transition");
  const motion = pick<"auto" | "none">(["auto", "none"], data.motion, "auto", "motion");
  const motionStrength = pick<MotionStrength>(MOTION_STRENGTHS, data.motionStrength, "subtle", "motion strength");
  const shotRows = Array.isArray(data.shots)
    ? data.shots.filter((row): row is Record<string, unknown> => !!row && typeof row === "object" && !Array.isArray(row)).slice(0, 200)
    : [];
  const shots: NonNullable<KdenliveEditPlan["shots"]> = [];
  const lineIds = new Set(parts.map(part => part.key));
  for (const row of shotRows) {
    if (typeof row.lineId !== "string" || !lineIds.has(row.lineId) || shots.some(shot => shot.lineId === row.lineId)) continue;
    const shot: (typeof shots)[number] = { lineId: row.lineId };
    if (row.transitionIn !== undefined) shot.transitionIn = pick<TransitionStyle>(TRANSITION_STYLES, row.transitionIn, transition, "transition");
    if (row.move !== undefined) shot.move = pick<CameraMove>(CAMERA_MOVES, row.move, "none", "camera move");
    if (row.strength !== undefined) shot.strength = pick<MotionStrength>(MOTION_STRENGTHS, row.strength, motionStrength, "motion strength");
    if (shot.transitionIn || shot.move || shot.strength) shots.push(shot);
  }


  // With an own voiceover, cues land on the heard word (Whisper's cached word times) instead of a word-count estimate.
  const wordStarts = cut.voiceoverId
    ? await ownWordStarts(projectId, cut.voiceoverId, cut.lines.filter(l => l.voiceRange && lineStarts.has(l.id)).map(l => ({ id: l.id, range: l.voiceRange!, text: l.text })), signal)
    : new Map<ID, number[]>();

  // Pauses for a fast narration: silence cut into the own voiceover between a line's sentences, and extra time
  // after every line. Word times after a cut move with it, so captions and sounds stay on their words.
  const pauseRow = data.pauses && typeof data.pauses === "object" && !Array.isArray(data.pauses) ? data.pauses as Record<string, unknown> : null;
  const pauseSec = (value: unknown) => typeof value === "number" && isFinite(value) ? Math.max(0, Math.min(1.5, value)) : 0;
  const pauses = { sentenceSec: pauseSec(pauseRow?.sentenceSec), lineSec: pauseSec(pauseRow?.lineSec) };
  let sentenceCuts = 0;
  if (pauses.sentenceSec || pauses.lineSec) {
    for (const part of parts) {
      if (!part.narration) continue;
      part.duration += pauses.lineSec;
      const words = wordStarts.get(part.key);
      if (!pauses.sentenceSec || !part.voiceFile || !words?.length) continue;
      // Token i ends a sentence when . ? ! or … follows it (after closing quotes); never after the line's last word.
      const ends: number[] = [];
      let i = 0;
      for (const m of part.narration.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)) {
        if (/^["”’']*(?:[.?!…]|\.\.\.)/.test(part.narration.slice(m.index + m[0].length)) && i + 1 < words.length) ends.push(i);
        i++;
      }
      if (!ends.length) continue;
      const pcm = parseWav(await fs.readFile(part.voiceFile));
      const frameBytes = pcm.channels * 2;
      const samples = Math.floor(pcm.data.length / frameBytes);
      const win = Math.max(1, Math.round(pcm.sampleRate * 0.02));
      const energy = (from: number) => { let e = 0; for (let k = from; k < Math.min(samples, from + win); k++) { const v = pcm.data.readInt16LE(k * frameBytes); e += v * v; } return e; };
      const cuts: number[] = []; // sample positions
      for (const e of ends) {
        const from = Math.round((words[e] + 0.12) * pcm.sampleRate), to = Math.round(words[e + 1] * pcm.sampleRate) - win;
        if (!(to > from)) continue;
        let best = from, bestE = Infinity;
        for (let k = from; k <= to; k += Math.max(1, Math.round(win / 2))) { const v = energy(k); if (v < bestE) { bestE = v; best = k; } }
        cuts.push(best);
      }
      if (!cuts.length) continue;
      const gap = Buffer.alloc(Math.round(pauses.sentenceSec * pcm.sampleRate) * frameBytes);
      const pieces: Buffer[] = [];
      let at = 0;
      for (const c of cuts) { pieces.push(pcm.data.subarray(at * frameBytes, c * frameBytes), gap); at = c; }
      pieces.push(pcm.data.subarray(at * frameBytes));
      const file = part.voiceFile.replace(/\.wav$/, `.pause${Math.round(pauses.sentenceSec * 1000)}.wav`);
      await fs.writeFile(file, encodeWav({ ...pcm, data: Buffer.concat(pieces) }));
      const added = cuts.length * pauses.sentenceSec;
      part.voiceFile = file;
      part.voiceSeconds += added;
      part.duration += added;
      const cutTimes = cuts.map(c => c / pcm.sampleRate);
      wordStarts.set(part.key, words.map(t => t + cutTimes.filter(c => c <= t).length * pauses.sentenceSec));
      sentenceCuts += cuts.length;
    }
    layout();
    styleNotes.push(`pauses: ${sentenceCuts} between sentences (${pauses.sentenceSec} s), ${pauses.lineSec} s after each line`);
  }
  // Pauses ("beats") after lines: the line's picture holds after the voice, or a dark screen follows it. Each makes
  // the edit longer, so they are applied before any cue is timed.
  const beatRows = data.beats === undefined || data.beats === null ? [] : asArray(data.beats, "beats", 40);
  const beats: KdenliveBeat[] = [];
  for (const row of beatRows) {
    const lineId = typeof row.afterLineId === "string" ? row.afterLineId : "";
    if (!lineIds.has(lineId) || beats.some(beat => beat.afterLineId === lineId)) {
      styleNotes.push("a pause after a line that isn't in this edit was skipped");
      continue;
    }
    const seconds = typeof row.seconds === "number" && isFinite(row.seconds) ? Math.max(0.4, Math.min(4, row.seconds)) : 1;
    const beat: KdenliveBeat = { afterLineId: lineId, seconds, screen: pick<"hold" | "blank">(["hold", "blank"], row.screen, "hold", "pause screen") };
    if (typeof row.text === "string" && row.text.trim()) {
      beat.text = row.text.trim().slice(0, 60);
      beat.style = pick<"glow" | "neon">(["glow", "neon"], row.style, "glow", "caption style");
    }
    const sound = row.sound && typeof row.sound === "object" && !Array.isArray(row.sound) ? row.sound as Record<string, unknown> : null;
    if (sound) {
      const id = typeof sound.assetId === "string" ? sound.assetId.trim() : "";
      if (allowedEffects.has(id)) {
        const volume = typeof sound.volumeDb === "number" && isFinite(sound.volumeDb) ? Math.max(-36, Math.min(0, sound.volumeDb)) : -20;
        beat.sound = { assetId: id, description: typeof sound.description === "string" && sound.description.trim() ? sound.description.trim().slice(0, 160) : byId.get(id)!.name, volumeDb: volume };
      } else {
        styleNotes.push(`the sound for a pause (“${String(sound.description ?? id).slice(0, 40)}”) isn't a sound-effect file here, so that pause is silent`);
      }
    }
    beats.push(beat);
  }
  /** Each beat's place: the line it follows (hold) or its own dark clip (blank), and when it starts in that clip. */
  const beatAt: { beat: KdenliveBeat; key: ID; offset: number }[] = [];
  if (beats.length) {
    const blank = beats.some(beat => beat.screen === "blank") ? path.join(kdenliveDir(projectId, cut.id), "beat-blank.png") : "";
    if (blank) {
      await fs.mkdir(path.dirname(blank), { recursive: true });
      await blankImage(blank, "0x0A0910", signal);
    }
    for (const [n, beat] of beats.entries()) {
      const at = parts.findIndex(part => part.key === beat.afterLineId);
      const line = parts[at];
      if (beat.screen === "hold") {
        beatAt.push({ beat, key: line.key, offset: line.duration });
        line.duration += beat.seconds;
      } else {
        const key = `beat-${n + 1}-${line.key}`;
        parts.splice(at + 1, 0, {
          key, assetId: "", file: blank, start: 0, duration: beat.seconds, hasAudio: false, voiceFile: null, still: true,
          sourceDuration: 0, voiceSeconds: 0, narration: "",
        });
        beatAt.push({ beat, key, offset: 0 });
      }
    }
    layout();
  }
  const resolvePhrase = (lineValue: unknown, phraseValue: unknown, kind: string, after = false) => {
    if (typeof lineValue !== "string" || typeof phraseValue !== "string" || !phraseValue.trim() || phraseValue.length > 120) {
      throw new ProviderError(`An AI ${kind} cue is missing its script phrase. Try again.`, 502);
    }
    const line = timeline.find(item => item.lineId === lineValue);
    if (!line) throw new ProviderError(`An AI ${kind} cue refers to a line that isn't in this edit. Try again.`, 502);
    const wordIndex = phraseWordIndex(line.text, phraseValue);
    if (wordIndex < 0) bad(`Could not find “${phraseValue}” in the script for an AI ${kind} cue. Try again.`, 502);
    const count = Math.max(1, line.text.trim().split(/\s+/).length);
    const tokens = (v: string) => v.toLocaleLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)?.length ?? 0;
    const at = after ? wordIndex + Math.max(1, tokens(phraseValue)) : wordIndex;
    // "after" the last word = when the next word starts, or when the voice ends if the phrase closes the line.
    const lineWords = tokens(line.text);
    const heard = at < lineWords ? wordStarts.get(line.lineId)?.[at] : undefined;
    const offset = heard ?? (after && at >= lineWords ? line.voiceSec : line.voiceSec * Math.min(0.98, at / count));
    const start = lineStarts.get(line.lineId)! + 0.15 + offset + (after ? 0.05 : 0);
    return { line, start };
  };
  const stringValue = (value: unknown, label: string, maxLength: number) => {
    if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
      throw new ProviderError(`The AI returned invalid ${label}. Try again.`, 502);
    }
    return value.trim();
  };
  const numeric = (value: unknown, label: string): number => {
    if (typeof value !== "number" || !isFinite(value)) {
      throw new ProviderError(`The AI returned invalid ${label}. Try again.`, 502);
    }
    return value;
  };
  const missing = missingRows.map(row => stringValue(row.description, "missing-audio note", 120));
  const adjustments: string[] = [...styleNotes];
  // The AI's file pick is only a provisional, name-based guess; with local analysis on, the sound decides.
  const providedId = (value: unknown) => (typeof value === "string" ? value.trim().slice(0, 100) : "");
  const musicSettings = musicRows.map((row, index) => {
    const description = stringValue(row.description, "music sound description", 160);
    const assetId = providedId(row.assetId);
    const rawStart = numeric(row.startSec, "music start time");
    const rawEnd = numeric(row.endSec, "music end time");
    const rawVolume = numeric(row.volumeDb, "music volume");
    const rawFadeIn = numeric(row.fadeInSec, "music fade-in");
    const rawFadeOut = numeric(row.fadeOutSec, "music fade-out");
    const startSec = Math.max(0, Math.min(total, rawStart));
    const endSec = Math.max(0, Math.min(total, rawEnd));
    const volumeDb = Math.max(-48, Math.min(0, rawVolume));
    const fadeInSec = Math.max(0, Math.min(8, rawFadeIn));
    const fadeOutSec = Math.max(0, Math.min(8, rawFadeOut));
    const changed: string[] = [];
    if (startSec !== rawStart || endSec !== rawEnd) changed.push("timing clipped to the edit duration");
    if (volumeDb !== rawVolume) changed.push("volume limited to -48–0 dB");
    if (fadeInSec !== rawFadeIn || fadeOutSec !== rawFadeOut) changed.push("fade limited to 0–8 seconds");
    if (changed.length) adjustments.push(`Music cue ${index + 1}: ${changed.join(", ")}.`);
    if (endSec <= startSec) {
      throw new ProviderError(`Music cue ${index + 1} (“${description}”) does not overlap the ${Math.round(total)}-second edit. Try again.`, 502);
    }
    const fromSec = typeof row.fromSec === "number" && isFinite(row.fromSec) && row.fromSec > 0 ? Math.min(600, row.fromSec) : 0;
    return { assetId, description, startSec, endSec, volumeDb, fadeInSec, fadeOutSec, fromSec };
  });
  const effectSettings = effectRows.map((row, index) => {
    const description = stringValue(row.description, "sound-effect description", 160);
    const assetId = providedId(row.assetId);
    const volumeDb = numeric(row.volumeDb, "sound-effect volume");
    if (volumeDb < -36 || volumeDb > 0) {
      throw new ProviderError(`Sound-effect cue ${index + 1} has an unsupported volume (${volumeDb} dB; allowed -36 to 0 dB).`, 502);
    }
    const phrase = stringValue(row.phrase, "sound-effect phrase", 120);
    const after = row.at === "after";
    const { line, start } = resolvePhrase(row.lineId, phrase, "sound-effect", after);
    const durationSec = typeof row.durationSec === "number" && isFinite(row.durationSec) && row.durationSec > 0 ? Math.min(8, Math.max(0.3, row.durationSec)) : undefined;
    return { assetId, description, volumeDb, phrase, line, start, durationSec, after };
  });
  const textSettings = textRows.map(row => {
    const phrase = stringValue(row.phrase, "text cue phrase", 120);
    const { line, start } = resolvePhrase(row.lineId, phrase, "text");
    const durationSec = numeric(row.durationSec, "text duration");
    const textValue = stringValue(row.text, "on-screen text", 120);
    if (durationSec < 0.6 || durationSec > 8) {
      bad("The AI returned an invalid on-screen text cue.", 502);
    }
    const style = pick<"glow" | "neon">(["glow", "neon"], row.style, "glow", "caption style");
    const position = pick<CaptionPosition>(CAPTION_POSITIONS, row.position, "low", "caption position");
    return { line, start, phrase, durationSec, textValue, style, position, centerY: CAPTION_Y[position] };
  });
  const beatText = beatAt.filter(item => item.beat.text).map(item => ({
    line: timeline.find(entry => entry.lineId === item.key)!, start: lineStarts.get(item.key)! + item.offset + 0.08,
    phrase: "", durationSec: 8, textValue: item.beat.text!, style: item.beat.style ?? ("glow" as const),
    position: "low" as CaptionPosition, centerY: item.beat.screen === "blank" ? 540 : CAPTION_Y.low,
  }));
  const audioTargets: AudioMatchTarget[] = [
    ...musicSettings.map((row, index) => ({ key: `music-${index}`, description: row.description, kind: "music" as const, candidateIds: [...allowedMusic] })),
    ...effectSettings.map((row, index) => ({ key: `effect-${index}`, description: row.description, kind: "sound effect" as const, candidateIds: [...allowedEffects] })),
  ];
  const analysisCandidateIds = [...new Set(audioTargets.flatMap(target => target.candidateIds))];
  const blueprintDraft: KdenliveBlueprintDraft = { key: blueprintKey, provider, response: data };
  job.blueprintDraft = blueprintDraft;
  await patch(projectId, job.id, { blueprintDraft: job.blueprintDraft });
  const audioMatches = job.analyzeAudio && audioTargets.length
    ? await matchAudioContent(
      await Promise.all(analysisCandidateIds.map(async id => {
        const asset = byId.get(id)!;
        return { id, name: asset.name, file: await getPath(id), tags: asset.tags, notes: asset.notes };
      })),
      audioTargets,
      progress,
      signal,
    )
    : new Map<string, AudioMatch>();
  const analyzedAudioCount = job.analyzeAudio && audioTargets.length ? analysisCandidateIds.length : 0;
  const picks: string[] = [];
  const pickedEffects = new Set<ID>();
  /** The file for a cue, or null (reported as missing) when nothing in the library fits. */
  const resolveAudio = (key: string, description: string, aiPick: string, allowed: Set<ID>): ID | null => {
    if (allowed === allowedMusic && byId.has(choice)) {
      picks.push(`“${description}” → ${byId.get(choice)!.name} (your choice)`); // a music file the user picked always wins
      return choice;
    }
    if (job.analyzeAudio) {
      const match = audioMatches.get(key);
      if (match?.assetId && allowed.has(match.assetId)) {
        const again = allowed === allowedEffects && pickedEffects.has(match.assetId);
        if (allowed === allowedEffects) pickedEffects.add(match.assetId);
        picks.push(`“${description}” → ${byId.get(match.assetId)!.name} (by ${match.why}${again ? "; used again: no other file fits, add one for variety" : ""})`);
        return match.assetId;
      }
      missing.push(`No good match for “${description}” in your audio${match?.closest ? ` (closest: ${match.closest})` : ""}; add a file whose name or tags describe it`);
      return null;
    }
    if (aiPick && allowed.has(aiPick)) {
      picks.push(`“${description}” → ${byId.get(aiPick)!.name} (by name)`);
      return aiPick;
    }
    missing.push(`No suitable file for “${description}” (the AI's pick wasn't an allowed ${allowed === allowedMusic ? "music" : "sound-effect"} file)`);
    return null;
  };

  const planMusic: KdenliveEditPlan["music"] = [];
  const music: KdenliveAudioCue[] = [];
  for (const [index, row] of musicSettings.entries()) {
    const assetId = resolveAudio(`music-${index}`, row.description, row.assetId, allowedMusic);
    if (!assetId) continue;
    const file = await getPath(assetId);
    // Level the file first: the same volumeDb then sounds equally loud on a loud mastered track and a quiet piano.
    const lufs = await integratedLoudness(file, signal).catch(() => null);
    const level = lufs === null ? 0 : Math.max(-15, Math.min(15, MUSIC_REF_LUFS - lufs));
    if (lufs !== null) picks.push(`${byId.get(assetId)!.name}: ${lufs.toFixed(1)} LUFS, levelled ${level >= 0 ? "+" : ""}${level.toFixed(1)} dB`);
    planMusic.push({ assetId, description: row.description, startSec: row.startSec, endSec: row.endSec, volumeDb: row.volumeDb, fadeInSec: row.fadeInSec, fadeOutSec: row.fadeOutSec, ...(row.fromSec ? { fromSec: row.fromSec } : {}) });
    music.push({
      file, start: row.startSec, duration: row.endSec - row.startSec,
      volumeDb: row.volumeDb + level, fadeInSec: row.fadeInSec, fadeOutSec: row.fadeOutSec, loop: true, ...(row.fromSec ? { fromSec: row.fromSec } : {}),
    });
  }
  const planEffects: KdenliveEditPlan["soundEffects"] = [];
  const effects: KdenliveAudioCue[] = [];
  // Where the next narrated line's voice starts (its clip start + the 0.15 s lead-in), or the end of the edit.
  const nextVoiceAt = (lineId: ID) => {
    const i = timeline.findIndex(item => item.lineId === lineId);
    for (let j = i + 1; j >= 1 && j < timeline.length; j++) if (timeline[j].text.trim()) return timeline[j].startSec + 0.15;
    return total;
  };
  // A sound louder than -30 dB never plays over the next line's narration (a punchline sound after the joke used to run
  // 1-2 s into the next sentence); it fades out as that voice starts. Quieter beds (ambience at -30 dB or less) may run on.
  const untilNextVoice = (lineId: ID, start: number, volumeDb: number) => volumeDb > -30 ? Math.max(0.25, nextVoiceAt(lineId) + 0.1 - start) : Infinity;
  for (const [index, row] of effectSettings.entries()) {
    const assetId = resolveAudio(`effect-${index}`, row.description, row.assetId, allowedEffects);
    if (!assetId) continue;
    const file = await getPath(assetId);
    // Skip the file's silent start so the sound is heard on its word, not up to 0.7 s later.
    const lead = await leadingSilence(file, signal).catch(() => 0);
    const sourceDuration = Math.max(0.25, (await getDuration(assetId)) - lead);
    // A sound ends with its line (plus 0.3 s) so a long file (an 8 s tape rewind) doesn't run into the next lines,
    // unless the plan gives it a length ("durationSec", e.g. ticking that runs across two lines).
    const lineEnd = row.line.endSec + 0.3 - row.start;
    const wanted = row.durationSec ?? Math.max(0.6, lineEnd);
    const duration = Math.min(sourceDuration, 8, wanted, untilNextVoice(row.line.lineId, row.start, row.volumeDb), Math.max(0.25, total - row.start));
    planEffects.push({ assetId, description: row.description, lineId: row.line.lineId, phrase: row.phrase, volumeDb: row.volumeDb, ...(row.durationSec ? { durationSec: row.durationSec } : {}), ...(row.after ? { at: "after" as const } : {}) });
    effects.push({ file, start: row.start, duration, volumeDb: row.volumeDb, fadeInSec: 0.02, fadeOutSec: duration < sourceDuration - 0.05 ? 0.3 : 0.04, ...(lead > 0.02 ? { fromSec: lead } : {}) });
  }
  for (const item of beatAt) {
    const sound = item.beat.sound;
    if (!sound) continue;
    const start = lineStarts.get(item.key)! + item.offset + 0.05;
    const soundFile = await getPath(sound.assetId);
    const lead = await leadingSilence(soundFile, signal).catch(() => 0);
    const sourceDuration = Math.max(0.25, (await getDuration(sound.assetId)) - lead);
    const duration = Math.min(sourceDuration, 8, item.beat.seconds + 0.4, untilNextVoice(item.key, start, sound.volumeDb), Math.max(0.25, total - start));
    picks.push(`pause after line ${parts.findIndex(part => part.key === item.beat.afterLineId) + 1}: ${byId.get(sound.assetId)!.name}`);
    effects.push({ file: soundFile, start, duration, volumeDb: sound.volumeDb, fadeInSec: 0.02, fadeOutSec: duration < sourceDuration - 0.05 ? 0.3 : 0.04, ...(lead > 0.02 ? { fromSec: lead } : {}) });
  }
  const planText: KdenliveEditPlan["textCues"] = [];
  const text: KdenliveOverlayCue[] = [];
  const captions: { text: string; style: "glow" | "neon"; centerY: number }[] = [];
  const allText = [...textSettings, ...beatText];
  for (const [index, row] of allText.entries()) {
    if (index < textSettings.length) planText.push({ lineId: row.line.lineId, phrase: row.phrase, text: row.textValue, durationSec: row.durationSec, ...(row.style !== "glow" ? { style: row.style } : {}), ...(row.position !== "low" ? { position: row.position } : {}) });
    const centerY = row.centerY;
    captions.push({ text: row.textValue, style: row.style, centerY });
    // A caption ends with its line (never over the next line's picture), and pops in around its centre (y 760).
    const lineLeft = row.line.endSec - 0.05 - row.start;
    // …and gives way to the next caption on the same line (captions that follow the narration phrase by phrase).
    const next = allText.filter(other => other.line.lineId === row.line.lineId && other.start > row.start + 0.05).sort((a, b) => a.start - b.start)[0];
    const untilNext = next ? next.start - 0.03 - row.start : Infinity;
    text.push({ file: "", start: row.start, duration: Math.max(0.4, Math.min(row.durationSec, lineLeft, untilNext, total - row.start)), fadeInSec: 0.06, fadeOutSec: next ? 0.04 : 0.12, pop: { x: 960, y: centerY } });
  }
  if (typeof job.editPrompt === "string" && job.editPrompt.length && !missing.length && !music.length && !effects.length && !text.length) {
    missing.push("No music, sound-effect, or text cues could be matched from this blueprint.");
  }
  const plan: KdenliveEditPlan = { music: planMusic, soundEffects: planEffects, textCues: planText, karaoke, transition, motion, motionStrength, shots, ...(beats.length ? { beats } : {}), ...(pauses.sentenceSec || pauses.lineSec ? { pauses } : {}) };
  return { plan, music, effects, text, captions, provider, missing, adjustments, picks, analyzedAudioCount };
}

function xmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function karaokeSvg(words: string[], active: number): string {
  const rows: { words: { text: string; index: number }[]; length: number }[] = [];
  for (const [index, word] of words.entries()) {
    let row = rows.at(-1);
    if (!row || (row.words.length && row.length + word.length + 1 > 36)) {
      row = { words: [], length: 0 };
      rows.push(row);
    }
    row.words.push({ text: word, index });
    row.length += word.length + (row.words.length > 1 ? 1 : 0);
  }
  const firstY = 900 - (rows.length - 1) * 39;
  const text = rows.map((row, i) => {
    const spans = row.words.map(word => `<tspan fill="${word.index === active ? "#ddb877" : "#ffffff"}">${xmlText(word.text)} </tspan>`).join("");
    // Outline first, letters on top: Kdenlive's SVG renderer ignores paint-order (the outline covered the letters).
    const attrs = `x="960" y="${firstY + i * 78}" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="62" font-weight="700"`;
    const outline = row.words.map(word => `${xmlText(word.text)} `).join("");
    return `<text ${attrs} fill="#15110c" stroke="#15110c" stroke-width="9" stroke-linejoin="round">${outline}</text><text ${attrs}>${spans}</text>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080">${text}</svg>`;
}

/** Writes the cut's edit as a Kdenlive project (+ captions); the voice lines are linked next to it so the project doesn't depend on the cache. */
/** Kdenlive's clip hash (names its proxy files): md5 of the first and last MB, or of the whole file up to 2 MB. */
async function kdenliveFileHash(file: string): Promise<string> {
  const MB = 1_000_000;
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    const hash = createHash("md5");
    if (size <= 2 * MB) hash.update(await fs.readFile(file));
    else {
      const head = Buffer.alloc(MB), tail = Buffer.alloc(MB);
      await handle.read(head, 0, MB, 0);
      await handle.read(tail, 0, MB, size - MB);
      hash.update(head).update(tail);
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

async function runKdenlive(projectId: string, cut: StoryCut, job: StoryJob, progress: (m: string) => void, signal: AbortSignal, skipVoice: boolean, reusedReview?: { lines: StoryCutLine[]; notes: string }, savedDrafts: KdenliveBlueprintDraft[] = []) {
  let exportCut = cut;
  let aiNotes = "";
  let editPlan: KdenliveEditPlan | null = null;
  let musicCues: KdenliveAudioCue[] = [];
  let soundEffects: KdenliveAudioCue[] = [];
  let textCues: KdenliveOverlayCue[] = [];
  if (job.aiEdit && job.keepClips) {
    aiNotes = " Kept your clip choices (no AI clip review).";
  } else if (job.aiEdit) {
    let review: { lines: StoryCutLine[]; notes: string };
    const segmentIds = new Set(cut.segments.map(segment => segment.id));
    const savedById = new Map(reusedReview?.lines.map(line => [line.id, line]) ?? []);
    // Clip checks are kept in the project (line.fit), so a new AI edit only reviews lines that aren't checked
    // yet: new lines, lines whose scene was changed by hand, or whose text was edited (both clear the fit).
    // "Review all clips again" (recheckClips) ignores earlier checks, except lines a retried attempt finished.
    const reviewInput = cut.lines.map(line => {
      const options = line.options.filter(id => segmentIds.has(id));
      if (!line.sceneId || !segmentIds.has(line.sceneId)) return { ...line, options, fit: "" as const };
      const saved = savedById.get(line.id);
      if (saved?.fit && saved.text === line.text && saved.sceneId === line.sceneId) {
        // Finished by the attempt being retried (also when the browser hadn't imported it yet).
        return { ...line, options, offset: line.fit === saved.fit ? line.offset : saved.offset, fit: saved.fit };
      }
      if (!job.recheckClips && line.fit) return { ...line, options };
      return { ...line, options, fit: "" as const };
    });
    const reusedCount = reviewInput.filter(line => !!line.fit).length;
    const reviewTodo = reviewInput.filter(line => line.sceneId && line.text.trim() && !line.fit);
    const keptNote = `Kept ${reusedCount} clip${reusedCount === 1 ? "" : "s"} already checked earlier.`;
    if (reusedCount && !reviewTodo.length) {
      progress(`All ${reusedCount} clips were already checked; skipping the clip review.`);
      review = { lines: reviewInput, notes: `${keptNote} Tick “Review all clips again” to redo the check with this blueprint.` };
    } else {
      if (reusedCount) {
        progress(`Keeping ${reusedCount} checked clip${reusedCount === 1 ? "" : "s"}; reviewing only the ${reviewTodo.length} unchecked…`);
        // Saved now so a retry that fails again before its first batch still carries them forward.
        await patch(projectId, job.id, { lines: reviewInput.filter(line => !!line.fit) });
      }
      progress("AI is reviewing each line's clip options…");
      review = await checkClips(
        projectId, cut, reviewInput, progress,
        lines => patch(projectId, job.id, { lines }),
        true, signal, job.editPrompt ?? "", true,
      );
      if (reusedCount) review.notes = `${keptNote} ${review.notes}`;
    }
    const unchecked = review.lines.filter(l => l.sceneId && l.text.trim() && !l.fit).length;
    await patch(projectId, job.id, { lines: review.lines, notes: review.notes });
    if (unchecked) bad(`AI clip review was incomplete (${unchecked} line${unchecked === 1 ? "" : "s"} unchecked). Review the saved choices and try again.`);
    exportCut = { ...cut, lines: review.lines };
    aiNotes = ` AI reviewed the available clip options for ${review.lines.filter(l => l.sceneId && l.text.trim()).length} script lines.`;
  }
  const { parts, extended } = await prepareEdit(projectId, exportCut, progress, signal, !skipVoice);
  throwIfAborted(signal);
  if (job.aiEdit) {
    const planned = await createKdenliveEditPlan(projectId, exportCut, job, parts, progress, signal, savedDrafts);
    editPlan = planned.plan;
    musicCues = planned.music;
    soundEffects = planned.effects;
    textCues = planned.text;
    await patch(projectId, job.id, { editPlan });
    const textDir = kdenliveDir(projectId, exportCut.id);
    await fs.mkdir(textDir, { recursive: true });
    for (const old of await fs.readdir(textDir)) {
      if (/^blueprint-text-\d+\.(svg|png)$/.test(old)) await fs.rm(path.join(textDir, old), { force: true });
    }
    for (const [i, cue] of textCues.entries()) {
      throwIfAborted(signal);
      cue.file = path.join(textDir, `blueprint-text-${String(i + 1).padStart(3, "0")}.png`);
      await captionImage(planned.captions[i].text.trim().slice(0, 120), cue.file, { fontFile: CAPTION_FONT, style: planned.captions[i].style, centerY: planned.captions[i].centerY }, signal);
    }
    const missing = planned.missing.length ? ` Missing requested assets/cues: ${planned.missing.join("; ")}.` : "";
    const adjustments = planned.adjustments.length ? ` Adjusted AI settings: ${planned.adjustments.join("; ")}` : "";
    const picks = planned.picks.length ? ` Audio used: ${planned.picks.join("; ")}.` : "";
    aiNotes += ` Edit plan: ${musicCues.length} music section${musicCues.length === 1 ? "" : "s"}, ${soundEffects.length} sound effect${soundEffects.length === 1 ? "" : "s"}, ${textCues.length} text cue${textCues.length === 1 ? "" : "s"}; ${planned.plan.karaoke ? "karaoke highlights" : "no karaoke"}; ${describeLook(planned.plan)} (planned with ${planned.provider}).${planned.analyzedAudioCount ? ` Compared audio content locally across ${planned.analyzedAudioCount} track${planned.analyzedAudioCount === 1 ? "" : "s"}.` : ""}${picks}${adjustments}${missing}`;
  }
  progress("Writing the Kdenlive project…");
  const dir = kdenliveDir(projectId, exportCut.id);
  const voiceDir = path.join(dir, "voice");
  await fs.rm(voiceDir, { recursive: true, force: true });
  await fs.mkdir(voiceDir, { recursive: true });
  for (const old of await fs.readdir(dir)) {
    if (/^karaoke-line-\d+-word-\d+\.svg$/.test(old)) await fs.rm(path.join(dir, old), { force: true });
  }
  const clips: KdenliveClip[] = [];
  // Stock footage gets a warm, slightly softer grade so it sits beside illustrated pictures and cards.
  const projectNow = await readProject(projectId);
  // Teal-orange grade on stock clips and pictures; never on motion graphics, memes or film/TV clips (their look is the joke).
  const ungraded = ["motion-graphic", "brain-card", "meme", "movie", "youtube", "sketch"];
  const gradedIds = new Set(projectNow.assets.filter(a => (a.tags.includes("stock") || a.kind === "image") && !a.tags.some(t => ungraded.includes(t))).map(a => a.id));
  // Project files are stored as files/<assetId>.<ext>: show their real names in Kdenlive's bin.
  const assetNames = new Map(projectNow.assets.map(a => [a.id, a.name]));
  const clipName = (file: string) => assetNames.get(path.basename(file).replace(/\.[^.]+$/, ""));
  // Proxies Kdenlive already made (named by its file hash): written into the rebuilt project so they stay on.
  const proxyDirs = [path.join(path.dirname(dir), "proxy"), path.join(dir, "proxy")];
  const proxies = new Map<string, { hash: string; proxy: string }>();
  for (const f of new Set(parts.filter(p => !p.still).map(p => p.file))) {
    const hash = await kdenliveFileHash(f).catch(() => null);
    if (!hash) continue;
    for (const d of proxyDirs) {
      const proxy = path.join(d, `${hash}.mov`);
      if ((await fs.stat(proxy).catch(() => null))?.size) { proxies.set(f, { hash, proxy }); break; }
    }
  }
  let heldFrames = 0;
  for (const [i, p] of parts.entries()) {
    throwIfAborted(signal);
    let voiceFile: string | null = null;
    if (p.voiceFile) {
      voiceFile = path.join(voiceDir, `line-${String(i + 1).padStart(3, "0")}.wav`);
      await fs.link(p.voiceFile, voiceFile).catch(() => fs.copyFile(p.voiceFile!, voiceFile!));
    }
    let tailStillFile: string | null = null;
    if (!p.still && p.duration > p.sourceDuration - p.start + 1 / FPS) {
      tailStillFile = path.join(dir, `freeze-line-${String(i + 1).padStart(3, "0")}.jpg`);
      await extractFreezeFrame(p.file, Math.max(0, p.sourceDuration - 1 / FPS), tailStillFile, signal);
      heldFrames++;
    }
    const captions: { file: string; duration: number }[] = [];
    const words = editPlan?.karaoke && p.narration.trim() ? p.narration.trim().split(/\s+/) : [];
    if (words.length) {
      const availableSeconds = Math.max(0, p.duration - 0.15);
      const captionSeconds = Math.min(availableSeconds, p.voiceSeconds || speakSeconds(p.narration, exportCut.voice.speed));
      const totalFrames = Math.max(words.length, Math.round(captionSeconds * FPS));
      const each = Math.floor(totalFrames / words.length);
      const remainder = totalFrames % words.length;
      for (const [wordIndex] of words.entries()) {
        throwIfAborted(signal);
        const file = path.join(dir, `karaoke-line-${String(i + 1).padStart(3, "0")}-word-${String(wordIndex + 1).padStart(3, "0")}.svg`);
        await fs.writeFile(file, karaokeSvg(words, wordIndex));
        captions.push({ file, duration: (each + (wordIndex < remainder ? 1 : 0)) / FPS });
      }
    }
    const shot = editPlan?.shots?.find(item => item.lineId === p.key);
    clips.push({
      file: p.file, sourceDuration: p.sourceDuration, hasAudio: p.hasAudio, still: !!p.still, start: p.start, duration: p.duration,
      voiceFile, voiceSeconds: p.voiceSeconds, label: p.narration, tailStillFile, captions,
      transitionIn: shot?.transitionIn, move: shot?.move, moveStrength: shot?.strength,
      grade: gradedIds.has(p.assetId) ? "teal-orange" : undefined,
    });
  }
  const name = (exportCut.title.trim() || "Story cut").replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 60) || "Story cut";
  const file = path.join(dir, `${name}.kdenlive`);
  throwIfAborted(signal);
  for (const old of await fs.readdir(dir)) if (/\.(kdenlive|srt)$/.test(old)) await fs.rm(path.join(dir, old), { force: true });
  await fs.writeFile(file, buildKdenlive(clips, {
    title: exportCut.title,
    filmVolume: exportCut.filmVolume,
    root: dir,
    musicCues,
    soundEffects,
    textCues,
    transition: editPlan?.transition,
    motion: editPlan?.motion,
    motionStrength: editPlan?.motionStrength,
    lumaDir: await kdenliveLumaDir(),
    clipName,
    proxyFor: file => proxies.get(file),
  }));
  const srt = buildSrt(clips);
  if (srt) await fs.writeFile(path.join(dir, `${name}.srt`), srt);
  throwIfAborted(signal);
  const total = parts.reduce((n, p) => n + p.duration, 0);
  const notes = `${parts.length} clips, ${Math.floor(total / 60)}:${String(Math.round(total % 60)).padStart(2, "0")} long: video track${skipVoice ? "" : ", voice track"} and film sound (${Math.round(exportCut.filmVolume * 100)}%), a guide at every line${srt ? ", captions in the .srt next to it (Kdenlive: Project → Subtitles → Import)" : ""}.${skipVoice ? " Narration was not generated; clip lengths are estimated from the script." : ""}${extended ? ` ${extended} clip${extended > 1 ? "s run" : " runs"} past the scene to fit ${skipVoice ? "the script" : "the voice"}.` : ""}${heldFrames ? ` Held the last frame on ${heldFrames} clip${heldFrames > 1 ? "s" : ""} to avoid black gaps while keeping the timeline and narration timing unchanged.` : ""}${aiNotes}`;
  let openWarning = "";
  if (!job.noOpen) {
    progress("Opening Kdenlive…");
    try {
      await openInKdenlive(file);
    } catch (e) {
      openWarning = ` The project was saved, but Kdenlive could not be opened automatically: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  await patch(projectId, job.id, {
    status: "succeeded", kdenlive: file, ...(job.aiEdit ? { lines: exportCut.lines } : {}), finishedAt: nowIso(),
    notes: `${notes}${openWarning}`,
  });
}

/** Opens a finished Kdenlive export (by job id, so no path comes from the browser). */
export async function openKdenliveJob(projectId: string, jobId: string): Promise<void> {
  const job = (await readSideFile<StoryJob[]>(projectId, "storycuts", [])).find(j => j.id === jobId && j.kind === "kdenlive");
  if (!job?.kdenlive) bad("That Kdenlive export isn't there any more. Export again.", 404);
  const dir = path.dirname(kdenliveDir(projectId, job!.cutId));
  if (!path.resolve(job!.kdenlive!).startsWith(path.resolve(dir) + path.sep)) bad("Invalid export path.", 400);
  await openInKdenlive(job!.kdenlive!);
}
