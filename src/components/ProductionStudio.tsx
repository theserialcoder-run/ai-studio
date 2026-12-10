"use client";
// Productions (stored as "story cuts"): one video made step by step, in the order a film is made:
// Brief → Script → Plan → Voice → Visuals → Sound → Edit → Review → Publish (see lib/production.ts).
// "Start from my footage" productions (mode "story") keep their single-page flow: footage → scenes → AI story.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MAX_TAKES, assetById, fileUrl, makeStoryCut, nowIso } from "@/lib/projectModel";
import { aiApi } from "@/lib/client/ai";
import { dropUnusedStock, useStoryCuts } from "@/lib/client/useStoryCuts";
import { DEFAULT_IMAGE_STYLE, IMAGE_STYLE_PRESETS, STORY_IMAGE_PROVIDERS, STORY_STYLES, countWords, formatTime, linePiece, segmentLength, speakSeconds, styleById, wordBudget, type StoryJobView } from "@/lib/storyCut";
import { newId } from "@/lib/projectModel";
import type { Asset, ID, StoryCut, StoryCutLine, StoryCutSegment } from "@/lib/types";
import { Dropdown } from "./Dropdown";
import { AssetPicker, EmptyState, Modal, PICK_CATEGORIES, pickCategory, UploadButton, useStudio } from "./studio";
import { LibraryPickButton } from "./VideoLibrary";
import { ProductionAi } from "./ProductionAi";
import { VoicePreview } from "./VoicePreview";
import { trackMedia } from "./NowPlaying";
import { FootageFinder, useDownloadImports } from "./FootageFinder";
import { DEFAULT_EDIT_PROMPT, PRODUCTION_STEPS, currentStep, linesWithClip, productionNoun, stepStates, type AskField, type ProductionStepId } from "@/lib/production";
import { useDownloads } from "@/lib/client/library";

const SENSITIVITY = [
  { value: 0.2, label: "Fewer scenes (only hard cuts)" },
  { value: 0.3, label: "Normal" },
  { value: 0.45, label: "More scenes" },
];
const KIND_LABEL: Record<StoryJobView["kind"], string> = { detect: "Scene detection", describe: "Scene descriptions", render: "Render", auto: "Analyze footage & match script", stock: "Find stock footage", check: "Check clip matches", kdenlive: "Kdenlive project", "footage-search": "Find online footage", restock: "Stock clips for weak lines", imagine: "AI pictures for weak lines", ytclips: "YouTube clips for weak lines" };

/** "83", "1:23" or "1:02:03" → seconds; "" → null. */
function parseTime(text: string): number | null {
  const t = text.trim();
  if (!t) return null;
  const parts = t.split(":").map(Number);
  if (parts.some(n => !isFinite(n) || n < 0)) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

const frameUrl = (projectId: ID, name: string) => `/api/projects/${projectId}/storycuts/frames/${name}`;
/** The frame where a line's piece starts (extracted and cached by the server). */
const lineVoiceUrl = (projectId: ID, cutId: ID, lineId: ID) => `/api/projects/${projectId}/storycuts/linevoice?cutId=${cutId}&lineId=${lineId}`;
const stillUrl = (projectId: ID, assetId: ID, time: number) => `/api/projects/${projectId}/storycuts/still?asset=${assetId}&t=${(Math.round(time * 10) / 10).toFixed(1)}`;
const FIT_LABEL = { good: "good fit", loose: "loose fit", poor: "poor fit" } as const;

/** The production and step last open in this project (if that production still exists). */
/** The production and step the current browser history entry points at, if it belongs to this tab. */
function historyPlace(ids: ID[]): { id: ID | null; step: ProductionStepId } | null {
  if (typeof window === "undefined") return null;
  const s = (window.history.state ?? {}) as { tab?: string; production?: ID | null; step?: ProductionStepId };
  if (s.tab !== "Productions" || !("production" in s)) return null;
  const id = s.production && ids.includes(s.production) ? s.production : null;
  return { id, step: s.step && PRODUCTION_STEPS.some(x => x.id === s.step) ? s.step : "script" };
}

function readRecent(key: string, ids: ID[]): { id: ID; step: ProductionStepId } | null {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null") as { id?: unknown; step?: unknown } | null;
    if (!saved || typeof saved.id !== "string" || !ids.includes(saved.id)) return null;
    const step = PRODUCTION_STEPS.find(s => s.id === saved.step)?.id ?? "script";
    return { id: saved.id, step };
  } catch {
    return null;
  }
}

function scrollToTop() {
  document.querySelector(".main-area")?.scrollTo({ top: 0 });
  window.scrollTo({ top: 0 });
}
const ASK_AI_KEY = "wonderboy.askAi";
const NUDGE = 0.5; // seconds per "earlier / later" click
/** 75.25 → "1:15.3" (voiceover cut points). */
const tenths = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;

export function ProductionStudio() {
  const { ws, project, notify, ai, go } = useStudio();
  const { jobs, tools, refresh } = useStoryCuts(ws);
  const downloads = useDownloads();
  useDownloadImports(ws, project, downloads.downloads, notify);
  // The open production and step are remembered per project, so switching tabs comes back to the same place.
  const recentKey = `wonderboy.production.${project.id}`;
  // Browser history wins (Back/Forward), then the last place remembered for this project.
  const [initial] = useState(() => historyPlace(project.storyCuts.map(c => c.id)) ?? readRecent(recentKey, project.storyCuts.map(c => c.id)));
  const [openId, setOpenId] = useState<ID | null>(initial?.id ?? null);
  const [step, setStep] = useState<ProductionStepId>(initial?.step ?? "script");
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newFrom, setNewFrom] = useState<"script" | "footage">("script");
  const [drawer, setDrawer] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  // The Ask AI panel beside the steps: open unless the creator closed it (remembered on this computer).
  const [askOpen, setAskOpen] = useState(() => { try { return localStorage.getItem(ASK_AI_KEY) === "open"; } catch { return false; } });
  const [busy, setBusy] = useState("");
  const [sensitivity, setSensitivity] = useState(0.3);
  const [overwriteDescriptions, setOverwriteDescriptions] = useState(false);
  const [previewId, setPreviewId] = useState<ID | null>(null);
  const [planning, setPlanning] = useState(false);
  const [addId, setAddId] = useState("");
  const [pickLineId, setPickLineId] = useState<ID | null>(null);
  /** "Copy clip" in a line window: the clip (scene + start second) to paste on another line. */
  const [copiedClip, setCopiedClip] = useState<{ sceneId: ID; offset: number; lineNo: number } | null>(null);
  /** The video whose scenes the scene picker shows (null = the list of videos). */
  const [pickVideoId, setPickVideoId] = useState<ID | null>(null);
  /** Clips ticked for deletion in the scene picker (asset ids); null = not selecting. */
  const [pickDelete, setPickDelete] = useState<Set<ID> | null>(null);
  const [pickDropScenes, setPickDropScenes] = useState<Set<ID> | null>(null);
  /** Choose scene: category chip and search text of the videos list. */
  const [pickCat, setPickCat] = useState("all");
  const [pickSearch, setPickSearch] = useState("");
  // Visuals: the storyboard filter and the line open in the editor window.
  const [lineFilter, setLineFilter] = useState<"all" | "weak" | "none">("all");
  const [openLineId, setOpenLineId] = useState<ID | null>(null);
  const [rescan, setRescan] = useState(false);
  const [restockLoose, setRestockLoose] = useState(false);
  const [imageProviderId, setImageProviderId] = useState("");
  const [imageStyle, setImageStyle] = useState(DEFAULT_IMAGE_STYLE);
  const [ytCcOnly, setYtCcOnly] = useState(false);
  const [recheckAll, setRecheckAll] = useState(false);
  const [skipKdenliveVoice, setSkipKdenliveVoice] = useState(false);
  const [kdenliveMusicChoice, setKdenliveMusicChoice] = useState("auto");
  const [kdenliveAnalyzeAudio, setKdenliveAnalyzeAudio] = useState(true);
  const [kdenliveRecheckClips, setKdenliveRecheckClips] = useState(false);
  const [kdenliveKeepClips, setKdenliveKeepClips] = useState(false);
  const [kdenliveReplan, setKdenliveReplan] = useState(false);
  const [kdenliveMusicCandidates, setKdenliveMusicCandidates] = useState<ID[]>([]);
  const [pickMusicCandidates, setPickMusicCandidates] = useState(false);
  const [lineQuery, setLineQuery] = useState<Record<ID, string>>({});
  // Ticks once a second while a job runs, so elapsed times stay live.
  const [now, setNow] = useState(() => Date.now());
  const anyRunning = jobs.some(j => j.status === "running");
  useEffect(() => {
    if (!anyRunning) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [anyRunning]);

  const cut = project.storyCuts.find(c => c.id === openId) ?? null;
  // An open preview is remembered by line/scene id, and the modes share line ids: switching mode (or story)
  // mounted the other mode's player with autoPlay, so a clip started playing out of view.
  const previewScope = `${cut?.id ?? ""}:${cut?.mode ?? ""}`;
  useEffect(() => { setPreviewId(null); }, [previewScope]);
  const audioProviders = ai.providers?.audio ?? [];
  const videoAssets = project.assets.filter(a => a.kind === "video");
  const audioAssets = project.assets.filter(a => a.kind === "audio" && !a.tags.includes("voiceover") && a.id !== cut?.voiceoverId);
  const availableMusicCandidateIds = kdenliveMusicCandidates.filter(id => audioAssets.some(a => a.id === id));
  const cutJobs = cut ? jobs.filter(j => j.cutId === cut.id) : [];
  const running = new Set(cutJobs.filter(j => j.status === "running").map(j => j.kind));
  const [voCheck, setVoCheck] = useState<ID[]>([]);
  const voAudio = useRef<{ el: HTMLAudioElement; end: number } | null>(null);
  const lineAudio = useRef<HTMLAudioElement | null>(null);
  /** Where the text cursor last was in each line's text box (for "Split line"). */
  const lineCaret = useRef<Map<ID, number>>(new Map());

  /** Matches the production's own voiceover to its lines (by its heard words; pauses + word counts as a fallback) and stores each line's range. */
  async function matchVoiceover(assetId: ID) {
    if (!cut) return;
    const spoken = cut.lines.filter(l => l.text.trim());
    if (!spoken.length) { notify("Your voiceover is saved. It is matched to the lines once the script is split into lines (Visuals)."); return; }
    setBusy("voiceover");
    try {
      await ws.saveNow(); // the server checks the file belongs to the saved project
      const r = await aiApi.matchVoiceover(project.id, assetId, spoken.map(l => ({ id: l.id, text: l.text })));
      const byId = new Map(r.ranges.map(x => [x.lineId, x]));
      editCut(c => {
        for (const l of c.lines) {
          const x = byId.get(l.id);
          if (x) l.voiceRange = { start: x.start, end: x.end }; else delete l.voiceRange;
        }
      }, "Matched the voiceover to the lines");
      setVoCheck(r.check);
      notify(r.notes);
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  /** The line's own voice (the same recording the edit uses), played with its clip or on its own. */
  function lineVoice(cutId: ID, lineId: ID, at = 0): HTMLAudioElement {
    if (!lineAudio.current) {
      lineAudio.current = new Audio();
      trackMedia(lineAudio.current, "Line voice");
    }
    const el = lineAudio.current;
    const src = lineVoiceUrl(project.id, cutId, lineId);
    if (!el.src.endsWith(src)) { el.src = src; el.preload = "auto"; }
    const start = () => { el.currentTime = Math.max(0, at); void el.play().catch(() => { /* not ready or refused */ }); };
    if (el.readyState >= 1) start(); else el.addEventListener("loadedmetadata", start, { once: true });
    return el;
  }

  function stopLineVoice() {
    lineAudio.current?.pause();
  }

  /** Plays one line's part of the voiceover (stops at its end). */
  function playVoiceRange(assetId: ID, start: number, end: number) {
    if (!voAudio.current) {
      const el = new Audio();
      const v = { el, end: 0 };
      el.addEventListener("timeupdate", () => { if (el.currentTime >= v.end) el.pause(); });
      trackMedia(el, "Your voiceover");
      voAudio.current = v;
    }
    const v = voAudio.current;
    const src = fileUrl(project.id, assetId);
    if (!v.el.src.endsWith(src)) v.el.src = src;
    v.end = end;
    v.el.currentTime = start;
    void v.el.play().catch(() => { /* the browser refused (e.g. file missing); nothing to do */ });
  }

  /** Moves the cut between a line and the line before it (both share that point in the recording). */
  function nudgeVoiceCut(lineId: ID, delta: number) {
    editCut(c => {
      const ranged = c.lines.filter(l => l.voiceRange);
      const i = ranged.findIndex(l => l.id === lineId);
      if (i <= 0) return;
      const prev = ranged[i - 1].voiceRange!, cur = ranged[i].voiceRange!;
      const t = Math.round(Math.min(cur.end - 0.2, Math.max(prev.start + 0.2, cur.start + delta)) * 100) / 100;
      prev.end = t;
      cur.start = t;
    }, "Moved a cut in the voiceover");
  }

  function editCut(fn: (c: StoryCut) => void, activity?: string) {
    if (!cut) return;
    ws.mutate(d => { const c = d.storyCuts.find(x => x.id === cut.id); if (c) { fn(c); c.updatedAt = nowIso(); } }, activity);
  }
  function editSegment(segId: ID, fn: (s: StoryCutSegment) => void, activity = "Edited a story cut") {
    editCut(c => { const s = c.segments.find(x => x.id === segId); if (s) fn(s); }, activity);
  }

  const noun = productionNoun(project.kind);

  /** An MP4 render or a Kdenlive project exists for this production. */
  const wasEdited = (c: StoryCut) => c.outputAssetIds.length > 0 || jobs.some(j => j.cutId === c.id && j.kind === "kdenlive" && j.status === "succeeded");

  // Every history entry of this tab says which production and step it shows, so Back returns there.
  useEffect(() => {
    const st = (window.history.state ?? {}) as Record<string, unknown>;
    if (!("production" in st)) window.history.replaceState({ ...st, tab: "Productions", production: openId, step }, "");
    const onPop = (e: PopStateEvent) => {
      const s = (e.state ?? {}) as { tab?: string; production?: ID | null; step?: ProductionStepId };
      if (s.tab !== "Productions" || !("production" in s)) return;
      const id = s.production && project.storyCuts.some(c => c.id === s.production) ? s.production : null;
      const at = s.step && PRODUCTION_STEPS.some(x => x.id === s.step) ? s.step : "script";
      setOpenId(id);
      setStep(at);
      setDrawer(false);
      remember(id, at);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
    // Registered once per mount; the handler only reads ids from the event.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Escape closes the Activity panel and the ⋯ menu (a click outside closes them too, via their backdrops).
  useEffect(() => {
    if (!drawer && !moreOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setDrawer(false); setMoreOpen(false); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer, moreOpen]);

  // The Ask AI button sits in the app's top bar (page.tsx renders an empty #topbar-slot there).
  const [topbarSlot, setTopbarSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setTopbarSlot(document.getElementById("topbar-slot")); }, []);

  // A take shown big (picture or the clip's part), above the line window.
  const [fullView, setFullView] = useState<StoryCutSegment | null>(null);
  const [pickAssetFor, setPickAssetFor] = useState<ID | null>(null);
  // ← / → step through lines while the line window is open (not while typing).
  useEffect(() => {
    if (!openLineId || !cut || fullView) return;
    const lines = cut.lines;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable)) return;
      const i = lines.findIndex(l => l.id === openLineId);
      const j = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : -1;
      if (j < 0 || j >= lines.length || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
      e.preventDefault();
      setPreviewId(null);
      setOpenLineId(lines[j].id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openLineId, cut, fullView]);

  function toggleAsk(open: boolean) {
    setAskOpen(open);
    try { localStorage.setItem(ASK_AI_KEY, open ? "open" : "closed"); } catch { /* local storage may be unavailable */ }
  }

  function pushPlace(id: ID | null, at: ProductionStepId) {
    window.history.pushState({ tab: "Productions", production: id, step: at }, "");
  }

  function remember(id: ID | null, at: ProductionStepId) {
    try {
      if (id) localStorage.setItem(recentKey, JSON.stringify({ id, step: at }));
      else localStorage.removeItem(recentKey);
    } catch { /* local storage may be unavailable */ }
  }

  function openProduction(id: ID, at?: ProductionStepId) {
    const c = project.storyCuts.find(x => x.id === id);
    if (!c) return;
    const target = at ?? currentStep(stepStates(project, c, wasEdited(c)));
    setOpenId(id);
    setStep(target);
    setDrawer(false);
    remember(id, target);
    pushPlace(id, target);
    scrollToTop();
  }

  function closeProduction() {
    setOpenId(null);
    setDrawer(false);
    remember(null, "script");
    pushPlace(null, "script");
    scrollToTop();
  }

  function goStep(next: ProductionStepId) {
    setStep(next);
    remember(openId, next);
    pushPlace(openId, next);
    scrollToTop();
  }

  function createProduction() {
    const title = newTitle.trim() || `${noun.one[0].toUpperCase()}${noun.one.slice(1)} ${project.storyCuts.length + 1}`;
    const c = makeStoryCut({ title, mode: newFrom === "footage" ? "story" : "stock", onlineSource: "pixabay" });
    ws.mutate(d => { d.storyCuts.push(c); }, `Created the ${noun.one} “${c.title}”`);
    setCreating(false);
    setNewTitle("");
    setNewFrom("script");
    setOpenId(c.id);
    setStep("script");
    remember(c.id, "script");
    pushPlace(c.id, "script");
    scrollToTop();
  }

  function deleteProduction(c: StoryCut) {
    if (!confirm(`Delete the ${noun.one} “${c.title}”? Rendered videos stay in Assets.`)) return;
    ws.mutate(d => { d.storyCuts = d.storyCuts.filter(x => x.id !== c.id); }, `Deleted the ${noun.one} “${c.title}”`);
    if (c.id === openId) closeProduction();
  }

  async function openKdenlive(jobId: ID) {
    try {
      await aiApi.openKdenlive(project.id, jobId);
      notify("Opening Kdenlive… (the first start can take a few seconds)");
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
      alert(e instanceof Error ? e.message : String(e));
    }
  }

  async function start(kind: StoryJobView["kind"], extra: { overwrite?: boolean; sensitivity?: number; rescan?: boolean; resume?: boolean; youtube?: boolean; archive?: boolean; ccOnly?: boolean; skipVoice?: boolean; aiEdit?: boolean; analyzeAudio?: boolean; editPrompt?: string; musicChoice?: string; musicCandidates?: ID[]; retrySourceJobId?: ID; recheckClips?: boolean; keepClips?: boolean; replan?: boolean; lineIds?: ID[]; includeLoose?: boolean; recheckAll?: boolean; onlineSource?: string; imageProvider?: string; imageStyle?: string; approvedPaid?: boolean } = {}) {
    if (!cut) return;
    setBusy(kind);
    try {
      await ws.saveNow(); // the server reads the saved project
      await aiApi.startStoryJob(project.id, { kind, cutId: cut.id, ...extra });
      await refresh();
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  async function cancelJob(jobId: ID) {
    try {
      await aiApi.cancelStoryJob(project.id, jobId);
      await refresh();
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    }
  }

  function findClips() {
    if (!cut) return;
    if (cut.lines.length && !confirm("Find clips again? This replaces the current lines and clip choices (your script text stays).")) return;
    void start("auto", { sensitivity, rescan });
    setRescan(false);
  }

  /** Failed steps can resume; AI Kdenlive edits can also retry after cancellation. */
  function canResume(j: StoryJobView): boolean {
    const retryable = j.kind === "kdenlive" ? j.status === "failed" || (j.status === "cancelled" && j.aiEdit === true) : j.status === "failed";
    return retryable && j.kind !== "stock" && j.kind !== "footage-search" && cutJobs.find(x => x.kind === j.kind)?.id === j.id
      && !cutJobs.some(x => x.status === "running" && x.kind !== "render");
  }

  /**
   * Continue where a failed job stopped. Its partial results are already in the project (scenes, descriptions,
   * lines, checked clips), and each step skips work that's done: describing skips described scenes, "Find clips"
   * no longer rescans, checking skips checked lines, and rendering reuses recorded voice lines.
   */
  function resume(j: StoryJobView) {
    if (j.kind === "auto") void (j.lines?.length ? start("check", { resume: true }) : start("auto", { sensitivity }));
    else if (j.kind === "check") void start("check", { resume: true, retrySourceJobId: j.id });
    else if (j.kind === "restock") void start("restock", { includeLoose: j.includeLoose });
    else if (j.kind === "imagine") void imagine(j.imageProvider, j.imageStyle, j.includeLoose);
    else if (j.kind === "ytclips") void start("ytclips", { includeLoose: j.includeLoose, ccOnly: j.ccOnly });
    else if (j.kind === "describe") void start("describe", { overwrite: false });
    else if (j.kind === "detect") void start("detect", { sensitivity });
    else if (j.kind === "render") void start("render");
    else if (j.kind === "kdenlive") void start("kdenlive", {
      skipVoice: j.skipVoice,
      aiEdit: j.aiEdit,
      analyzeAudio: j.analyzeAudio,
      editPrompt: j.editPrompt,
      musicChoice: j.musicChoice,
      musicCandidates: j.musicCandidates,
      recheckClips: j.recheckClips,
      keepClips: j.keepClips,
      ...(j.aiEdit ? { retrySourceJobId: j.id } : {}),
    });
  }

  function renderResume(j: StoryJobView) {
    if (!canResume(j)) return null;
    const retryKdenlive = j.kind === "kdenlive";
    return <button className="button secondary" disabled={!!busy} onClick={() => resume(j)}
      title={retryKdenlive ? "Retry with the same settings; reuse saved clip reviews and the AI blueprint when still valid" : "Continue where it stopped; finished work is kept"}>
      {retryKdenlive ? "Retry edit" : "Resume"}
    </button>;
  }

  /** Story picture models (commercial-use licences only), with their live status from /api/providers. */
  function storyImageModels() {
    return STORY_IMAGE_PROVIDERS.flatMap(p => {
      const info = ai.providers?.image.find(i => i.id === p.id);
      return info ? [{ ...p, info }] : [];
    });
  }

  /** The picture model in use: the one chosen, else the first that is set up. */
  function imageModelId() {
    const models = storyImageModels();
    return (models.find(m => m.id === imageProviderId) ?? models.find(m => m.info.configured))?.id ?? "";
  }

  /** Makes AI pictures for the weak lines (or the given lines); paid models ask first, with the price. */
  function imagine(providerId = imageModelId(), style = imageStyle, includeLoose = restockLoose, lineIds?: ID[]) {
    const model = storyImageModels().find(m => m.id === providerId);
    if (!cut) return;
    if (!model?.info.configured) { notify("No picture model is set up. Free option: FLUX.1 schnell on Cloudflare (see Settings → AI providers)."); return; }
    const count = lineIds?.length ?? cut.lines.filter(l => l.text.trim() && (l.fit === "poor" || (includeLoose && l.fit === "loose"))).length;
    const paid = model.info.billing === "paid";
    // Always ask first, with the cost and what this model already made today (pictures carry the model's id as a tag).
    const today = new Date().toDateString();
    const madeToday = project.assets.filter(a => a.tags.includes(providerId) && new Date(a.createdAt).toDateString() === today).length;
    const cost = paid ? `PAID: ${model.info.costNote}` : model.info.billing === "free-allocation" ? `Free daily allowance: ${model.info.costNote}` : model.info.costNote;
    if (!confirm(`Make ${count} AI picture${count === 1 ? "" : "s"} with ${model.info.label}?\n\n${cost}\nPictures made with this model today: ${madeToday}.\n\n${lineIds?.length && lineIds.every(id => cut.lines.find(x => x.id === id)?.picturePrompt?.trim()) ? "Uses your own picture prompt." : "The text AI also writes the picture prompts (one call to your text AI, e.g. Gemini's free quota) unless the scene plan already has shots or you wrote your own prompt."}`)) return;
    void start("imagine", { imageProvider: providerId, imageStyle: style, ...(lineIds ? { lineIds } : { includeLoose }), ...(paid ? { approvedPaid: true } : {}) });
  }

  /** Asks the AI for a scene plan (scenes with a place and an outfit; a shot and picture-or-stock per line) and applies it. */
  async function planScenes() {
    if (!cut || planning) return;
    if (cut.visualScenes.length && !confirm("Plan the scenes again? The AI writes new scenes and shots, replacing your edits to the current plan. Pictures and clips already made stay.")) return;
    setPlanning(true);
    try {
      await ws.saveNow();
      const r = await aiApi.planVisuals(project.id, cut.id);
      editCut(c => {
        c.visualScenes = r.scenes;
        for (const x of r.lines) { const l = c.lines.find(y => y.id === x.id); if (l) { l.shot = x.shot; l.visual = x.visual; } }
      }, "Planned the scenes with AI");
      notify(`Planned ${r.scenes.length} scenes (${r.provider}).`);
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setPlanning(false);
    }
  }

  /** Draws the planned pictures (all picture lines, or the given ones) after saying how many. */
  function drawPlanned(ids: ID[]) {
    if (!cut || !ids.length) return;
    if (ids.length > 1 && !confirm(`Draw ${ids.length} new pictures? Each line's current clip stays as an alternative. Free models use Cloudflare's daily allowance: if it runs out, the pictures made so far are kept and you can draw the rest tomorrow.`)) return;
    imagine(undefined, undefined, undefined, ids);
  }

  function renderScenePlan() {
    if (!cut || !cut.lines.length) return null;
    const person = project.characters.find(c => c.id === cut.characterId) ?? null;
    const refs = person ? [...new Set([person.primaryAssetId, ...person.referenceAssetIds].filter((x): x is string => !!x))] : [];
    const lineNo = new Map(cut.lines.map((l, i) => [l.id, i + 1]));
    const planned = new Set(cut.visualScenes.flatMap(s => s.lineIds));
    const pictureIds = cut.lines.filter(l => l.text.trim() && planned.has(l.id) && l.visual === "picture").map(l => l.id);
    const stockIds = cut.lines.filter(l => l.text.trim() && planned.has(l.id) && l.visual === "stock").map(l => l.id);
    const model = storyImageModels().find(m => m.id === imageModelId());
    const blocked = cutJobs.some(j => j.status === "running" && ["imagine", "restock", "check", "auto", "stock"].includes(j.kind));
    const llm = !ai.providers || !!ai.providers.activeLlm;
    const editScene = (id: ID, fn: (s: StoryCut["visualScenes"][number]) => void) => editCut(c => { const x = c.visualScenes.find(y => y.id === id); if (x) fn(x); }, "Edited a scene");
    return <section className="scene-plan">
      <h4 className="sub-title">Scenes and character <small className="muted">the AI plans the scenes first; every picture in a scene shares its place and outfit</small></h4>
      <div className="scene-plan-character">
        <label className="small">MAIN CHARACTER
          <Dropdown ariaLabel="Main character" value={cut.characterId ?? ""} onChange={v => editCut(c => { c.characterId = v || null; }, "Chose the main character")}
            options={[{ value: "", label: "None (the AI describes a person)" }, ...project.characters.map(ch => ({
              value: ch.id, label: ch.name || "Unnamed character",
              hint: `${new Set([ch.primaryAssetId, ...ch.referenceAssetIds].filter(Boolean)).size} photos`,
            }))]} />
        </label>
        {refs.length > 0 && <span className="ref-strip">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {refs.slice(0, 3).map(id => <img key={id} src={fileUrl(project.id, id)} alt="" />)}
        </span>}
        <button type="button" className="text-button" onClick={() => go("Characters")}>{project.characters.length ? "Manage characters →" : "Add a character →"}</button>
      </div>
      <small className="muted">{!person
        ? "Add your character in Characters with reference photos (a clear face, the full body, the hair) and a short Appearance text, then choose them here: every picture then shows the same person."
        : !refs.length ? `${person.name} has no reference photos yet. In Characters → ${person.name}, add a clear face photo, a full-body photo and one that shows the hair.`
        : model && !model.info.caps.maxReferences ? `${model.info.label} can't use reference photos: choose FLUX.2 [klein] 4B as the picture model (below) to keep ${person.name}'s face.`
        : `The first ${Math.min(3, refs.length)} reference photo${refs.length === 1 ? "" : "s"} of ${person.name} go with every picture${person.appearance.trim() ? "" : " (also write their Appearance in Characters: it helps)"}. Much more consistent, not guaranteed.`}</small>

      <div className="button-row">
        <button className="button primary" disabled={planning || !llm || blocked} onClick={() => void planScenes()}>
          {planning ? "Planning scenes… (up to a minute)" : cut.visualScenes.length ? "Plan scenes again" : "Plan scenes with AI"}
        </button>
        {cut.visualScenes.length > 0 && <>
          <button className="button secondary" disabled={!!busy || blocked || !pictureIds.length || !model?.info.configured} onClick={() => drawPlanned(pictureIds)}>
            Draw {pictureIds.length} picture{pictureIds.length === 1 ? "" : "s"}
          </button>
          <button className="button secondary" disabled={!!busy || blocked || !stockIds.length || (!!tools && !tools.stock)} onClick={() => void start("restock", { lineIds: stockIds })}>
            Find clips for {stockIds.length} stock line{stockIds.length === 1 ? "" : "s"}
          </button>
        </>}
      </div>
      {!llm && <small className="warn-text">Planning needs an AI key (GEMINI_API_KEY in .env.local).</small>}
      {cut.visualScenes.length > 0 && <small className="muted">Pictures use {model?.info.label ?? "the picture model below"}. For stock lines the AI searches twice, looks at up to 8 clips and picks one only if it really shows the line; otherwise the line is switched to a picture. Progress shows below.</small>}

      {cut.visualScenes.length > 0 && <details className="scene-plan-details">
        <summary>Show the {cut.visualScenes.length} scenes (where each one happens and what the character wears; you can edit them)</summary>
        <div className="scene-plan-list">
          {cut.visualScenes.map((s, k) => {
            const nums = s.lineIds.map(id => lineNo.get(id) ?? 0).filter(Boolean);
            const pics = s.lineIds.filter(id => cut.lines.find(l => l.id === id)?.visual === "picture").length;
            return <div key={s.id} className="scene-plan-card">
              <div className="scene-plan-head">
                <b>Scene {k + 1}</b>
                <input className="field" aria-label={`Scene ${k + 1} title`} value={s.title} onChange={e => editScene(s.id, x => { x.title = e.target.value; })} />
                <small className="muted">Lines {nums[0]}{nums.length > 1 ? `–${nums[nums.length - 1]}` : ""} · {pics} picture{pics === 1 ? "" : "s"} · {nums.length - pics} stock</small>
              </div>
              <label className="small">PLACE<textarea className="field" rows={2} value={s.place} onChange={e => editScene(s.id, x => { x.place = e.target.value; })} /></label>
              <label className="small">OUTFIT<input className="field" value={s.outfit} onChange={e => editScene(s.id, x => { x.outfit = e.target.value; })} /></label>
            </div>;
          })}
        </div>
      </details>}
    </section>;
  }

  /** Seconds of a video file, read by the browser (0 if it can't tell). */
  function videoSeconds(url: string): Promise<number> {
    return new Promise(resolve => {
      const v = document.createElement("video");
      const done = (n: number) => { v.removeAttribute("src"); v.load(); resolve(n); };
      v.preload = "metadata";
      v.onloadedmetadata = () => done(isFinite(v.duration) ? v.duration : 0);
      v.onerror = () => done(0);
      v.src = url;
      setTimeout(() => done(0), 15000);
    });
  }

  /** Puts the creator's own video or picture on one line. The old clip stays as an alternative; checks never switch it. */
  async function putOwnClip(lineId: ID, asset: Asset) {
    if (asset.kind !== "video" && asset.kind !== "image") { notify("Choose a video or a picture."); return; }
    const seconds = asset.kind === "video" ? await videoSeconds(fileUrl(project.id, asset.id)) : 0;
    editCut(c => {
      const l = c.lines.find(x => x.id === lineId);
      if (!l) return;
      const seg: StoryCutSegment = {
        id: newId(), assetId: asset.id, start: 0,
        end: asset.kind === "video" ? Math.max(1, seconds || 10) : Math.max(6, Math.ceil(speakSeconds(l.text, c.voice.speed) + 1)),
        frames: [], description: `My own ${asset.kind === "image" ? "picture" : "clip"}: ${asset.name}`, narration: "", skip: false,
      };
      c.segments.push(seg);
      l.options = [seg.id, ...(l.sceneId ? [l.sceneId] : []), ...l.options.filter(o => o !== l.sceneId)].slice(0, MAX_TAKES);
      l.sceneId = seg.id;
      l.offset = 0;
      l.fit = "";
      delete l.fitNote;
    }, "Used my own clip for a line");
    setPreviewId(null);
  }

  async function uploadOwnClip(lineId: ID, file: File) {
    setBusy(`line:${lineId}`);
    try {
      const [asset] = await ws.uploadFiles([file], (_d, assets) => { for (const a of assets) if (!a.tags.includes("own-clip")) a.tags.push("own-clip"); }, "Uploaded my own clip for a line");
      if (asset) await putOwnClip(lineId, { ...asset, tags: [...new Set([...asset.tags, "own-clip"])] });
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  /** A video or picture already in this project's assets, put on one line (tagged as the creator's own choice, so checks never swap it). */
  async function assetOwnClip(lineId: ID, assetId: ID) {
    const a = assetById(project, assetId);
    if (!a) return;
    if (!a.tags.includes("own-clip")) ws.mutate(d => { const x = d.assets.find(y => y.id === assetId); if (x && !x.tags.includes("own-clip")) x.tags.push("own-clip"); });
    await putOwnClip(lineId, a);
  }

  function renderAssetPick() {
    if (!pickAssetFor || !cut) return null;
    const n = cut.lines.findIndex(l => l.id === pickAssetFor) + 1;
    return <AssetPicker kinds={["video", "image"]} newestFirst single categorized title={`Choose a video or picture for line ${n}`}
      onPick={ids => { if (ids[0]) void assetOwnClip(pickAssetFor, ids[0]); }} onClose={() => setPickAssetFor(null)} />;
  }

  /** Removes a script line (narration + its clip from the video) after the user confirms; clip files stay in Assets. */
  function removeLine(l: StoryCutLine) {
    if (!cut) return;
    const n = cut.lines.findIndex(x => x.id === l.id) + 1;
    const text = l.text.trim();
    if (!confirm(`Remove line ${n} from the video?${text ? `\n\n“${text.length > 140 ? `${text.slice(0, 140)}…` : text}”` : ""}\n\nIts narration and clip leave the video (the clip files stay in Assets).`)) return;
    editCut(x => { x.lines = x.lines.filter(y => y.id !== l.id); }, "Removed a script line");
  }

  async function libraryOwnClip(lineId: ID, videoIds: ID[]) {
    let picked: Asset | undefined;
    await ws.importFromLibrary(videoIds.slice(0, 1), (_d, all) => {
      picked = all[0];
      if (picked && !picked.tags.includes("own-clip")) picked.tags.push("own-clip");
    }, "Added my own clip from Footage");
    if (picked) await putOwnClip(lineId, picked);
  }

  /** Every line can take the creator's own clip or picture (upload, or a video from Footage). */
  function renderOwnClipRow(l: StoryCutLine) {
    return <div className="own-clip-row">
      <span className="field-label">USE MY OWN CLIP OR PICTURE FOR THIS LINE</span>
      <div className="button-row">
        <label className={`button secondary${busy ? " disabled" : ""}`}>
          {busy === `line:${l.id}` ? "Uploading…" : "Upload a video or picture…"}
          <input type="file" accept="video/*,image/*" hidden disabled={!!busy} onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void uploadOwnClip(l.id, f); }} />
        </label>
        <button type="button" className="button secondary" disabled={!!busy} onClick={() => setPickAssetFor(l.id)}>Pick from Assets</button>
        <LibraryPickButton label="Pick from Footage" onPick={ids => libraryOwnClip(l.id, ids)} />
      </div>
      <small className="muted">It replaces this line&apos;s clip only; the old one stays as an alternative. “Check clips with AI” rates it but never swaps it.</small>
    </div>;
  }

  /** The line window's plan: its scene, the planned shot (editable), picture or stock. */
  function renderPlannedShot(l: StoryCutLine) {
    if (!cut) return null;
    const k = cut.visualScenes.findIndex(s => s.lineIds.includes(l.id));
    if (k < 0) return null;
    const s = cut.visualScenes[k];
    const blocked = cutJobs.some(j => j.status === "running" && ["imagine", "restock", "check", "auto", "stock"].includes(j.kind));
    return <div className="planned-shot">
      <small className="muted">Scene {k + 1}: {s.title}{s.place ? ` · ${s.place}` : ""}</small>
      <label className="small">PLANNED SHOT
        <textarea className="field" rows={2} value={l.shot ?? ""} onChange={e => editLine(l.id, x => { x.shot = e.target.value; }, "Edited a planned shot")} />
      </label>
      <div className="row-actions">
        <div className="chip-select" role="radiogroup" aria-label="Picture or stock clip">
          {(["picture", "stock"] as const).map(v => <button key={v} type="button" className={`chip${l.visual === v ? " on" : ""}`} aria-pressed={l.visual === v}
            onClick={() => editLine(l.id, x => { x.visual = v; }, "Changed a line's visual")}>{v === "picture" ? "AI picture" : "Stock clip"}</button>)}
        </div>
        <button className="button secondary" disabled={!!busy || blocked} title="Looks through your Assets (and the scenes of your own videos) and Pixabay for this shot, and puts the best match on the line. The current clip stays as another take."
          onClick={() => void start("restock", { lineIds: [l.id] })}>Find a clip</button>
        {l.visual !== "stock" && <button className="button secondary" disabled={!!busy || blocked || !l.shot?.trim()} onClick={() => imagine(undefined, undefined, undefined, [l.id])}>Draw this picture</button>}
      </div>
      {renderLive(cutJobs.find(j => j.status === "running" && ["imagine", "restock", "ytclips", "check", "auto", "stock"].includes(j.kind)))}
    </div>;
  }

  /** YouTube clips for the weak lines (or the given lines); asks about rights unless Creative Commons only. */
  function youtubeClips(lineIds?: ID[]) {
    if (!ytCcOnly && !confirm("Clips from ordinary YouTube videos stay their owners' property. On a monetized channel they can bring Content ID claims (the owner takes that video's ad money) or a reused-content review. Each clip's notes record its source. Continue?")) return;
    void start("ytclips", { ccOnly: ytCcOnly, ...(lineIds ? { lineIds } : { includeLoose: restockLoose }) });
  }

  /** Check clips + replace weak lines (stock, AI pictures, YouTube): shared by both script-line modes. */
  function renderWeakLineTools() {
    if (!cut || !cut.lines.some(l => l.sceneId && cut.segments.some(s => s.id === l.sceneId))) return null;
    const linesWithScene = cut.lines.filter(l => l.sceneId && cut.segments.some(s => s.id === l.sceneId));
    const poorCount = cut.lines.filter(l => l.fit === "poor" && l.text.trim()).length;
    const looseCount = cut.lines.filter(l => l.fit === "loose" && l.text.trim()).length;
    const weakCount = poorCount + (restockLoose ? looseCount : 0);
    const unrated = linesWithScene.filter(l => !l.fit && l.text.trim()).length;
    return <div className="find-clips">
              <div className="button-row">
                <button className="button secondary" disabled={!!busy || running.has("check") || running.has("auto")} onClick={() => void start("check", { recheckAll: recheckAll || !unrated })}>
                  {running.has("check") ? "Checking clips…" : recheckAll || !unrated ? `Check all ${linesWithScene.length} clips with AI` : `Check ${unrated} unrated clip${unrated === 1 ? "" : "s"} with AI`}
                </button>
                {unrated > 0 && unrated < linesWithScene.length && <label className="check inline">
                  <input type="checkbox" checked={recheckAll} onChange={e => setRecheckAll(e.target.checked)} />
                  <span>Re-check all lines</span>
                </label>}
              </div>
              <small className="warn-text">⚠ The check can switch a line to one of its listed alternatives from the same video and moves where each clip starts. It never downloads anything, and clips you uploaded yourself are only rated, never switched.</small>
              {renderLive(cutJobs.find(j => j.kind === "check"))}
              {!running.has("check") && <small className="muted">The AI looks at frames from each line&apos;s clip and its alternatives, keeps the one that shows the line best, starts it at the right moment and rates the fit strictly: “poor” means the pictures don&apos;t show what the line is about. Lines that already have a rating are skipped unless you tick “Re-check all lines”; replacing a clip or editing a line clears its rating. About 1–3 minutes for 30 lines.</small>}
              <div className="button-row">
                <button className="button secondary" disabled={!!busy || running.has("restock") || running.has("check") || running.has("auto") || !weakCount || (!!tools && !tools.stock)}
                  onClick={() => void start("restock", { includeLoose: restockLoose })}>
                  {running.has("restock") ? "Finding stock clips…" : `Replace ${weakCount} weak clip${weakCount === 1 ? "" : "s"} with stock footage`}
                </button>
                <label className="check inline">
                  <input type="checkbox" checked={restockLoose} onChange={e => setRestockLoose(e.target.checked)} />
                  <span>Also replace loose fits ({looseCount})</span>
                </label>
              </div>
              {renderLive(cutJobs.find(j => j.kind === "restock"))}
              {!running.has("restock") && <small className="muted">{tools && !tools.stock
                ? "Needs a free Pixabay API key (PIXABAY_API_KEY in .env.local)."
                : `For lines rated poor${restockLoose ? " or loose" : ""} (${poorCount} poor, ${looseCount} loose), the AI writes a stock search that fits your script, looks at the ${tools?.stock ?? "stock"} results and downloads the best one (free for commercial use; credits are in each clip's notes). Your old scene stays as an alternative. Run “Check clips with AI” first: earlier ratings were too generous.`}</small>}
              {renderImagine()}
              <details className="advanced" open={(cut.mode === "stock" && cut.onlineSource !== "pixabay") || cutJobs.some(j => j.kind === "ytclips" && j.status === "running")}>
                <summary>Other sources (risky for monetized videos)</summary>
                {renderYoutubeClips()}
              </details>
    </div>;
  }

  /** Line window: make an AI picture for this one line, with a model choice and the creator's own prompt (saved on the line). */
  function renderLinePicture(l: StoryCutLine, lineJob: boolean) {
    const models = storyImageModels();
    const value = imageModelId();
    const chosen = models.find(m => m.id === value);
    return <details className="picture-prompt">
      <summary>AI picture{l.picturePrompt ? " · your prompt" : ""}</summary>
      <label className="small">Your picture prompt (used word for word; empty = the scene plan&apos;s shot or the AI writes one)
        <textarea className="field textarea-small" value={l.picturePrompt ?? ""} maxLength={1500}
          placeholder="e.g. A young man in a grey hoodie stands frozen at an office vending machine, eyes wide, while a smiling woman walks up behind him holding two coffees. Bright office, afternoon light."
          onChange={e => editLine(l.id, x => { if (e.target.value.trim()) x.picturePrompt = e.target.value; else delete x.picturePrompt; })} />
      </label>
      <small className="muted">The picture style below is added to it{cut?.characterId ? ", and the main character's reference photos are sent if the model takes them" : ""}.</small>
      <div className="button-row">
        <Dropdown ariaLabel="Picture model" value={value} onChange={v => setImageProviderId(v)}
          options={models.map(m => ({
            value: m.id,
            label: `${m.info.label}${m.info.configured ? "" : " (not set up)"}`,
            hint: m.info.billing === "paid" ? "paid" : m.info.billing === "self-hosted" ? "your GPU" : "free",
            disabled: !m.info.configured,
          }))} />
        <button className="button secondary" disabled={!!busy || lineJob || !chosen?.info.configured} onClick={() => imagine(value, undefined, undefined, [l.id])}>Make picture</button>
      </div>
    </details>;
  }

  function renderImagine() {
    if (!cut) return null;
    const models = storyImageModels();
    const chosen = models.find(m => m.id === imageProviderId) ?? models.find(m => m.info.configured);
    const value = chosen?.id ?? "";
    const poor = cut.lines.filter(l => l.fit === "poor" && l.text.trim()).length;
    const loose = cut.lines.filter(l => l.fit === "loose" && l.text.trim()).length;
    const count = poor + (restockLoose ? loose : 0);
    const isRunning = cutJobs.some(j => j.status === "running" && j.kind === "imagine");
    const blocked = cutJobs.some(j => j.status === "running" && ["imagine", "restock", "check", "auto"].includes(j.kind));
    return <>
      <div className="button-row">
        <button className="button secondary" disabled={!!busy || blocked || !count || !chosen?.info.configured}
          onClick={() => imagine(value)}>
          {isRunning ? "Making pictures…" : `Make ${count} AI picture${count === 1 ? "" : "s"} for weak lines`}
        </button>
        <Dropdown ariaLabel="Picture model" value={value} onChange={v => setImageProviderId(v)}
          options={models.map(m => ({
            value: m.id,
            label: `${m.info.label}${m.info.configured ? "" : " (not set up)"}`,
            hint: m.info.billing === "paid" ? "paid" : m.info.billing === "self-hosted" ? "your GPU" : "free",
            disabled: !m.info.configured,
          }))} />
      </div>
      <div className="chip-select" role="radiogroup" aria-label="Picture style preset">
        {IMAGE_STYLE_PRESETS.map(p => <button key={p.id} type="button" className={`chip${imageStyle === p.style ? " on" : ""}`} aria-pressed={imageStyle === p.style} onClick={() => setImageStyle(p.style)}>{p.label}</button>)}
      </div>
      <label className="small">Picture style (the same for every picture; edit freely)
        <input className="field" value={imageStyle} onChange={e => setImageStyle(e.target.value)} placeholder={DEFAULT_IMAGE_STYLE} />
      </label>
      {renderLive(cutJobs.find(j => j.kind === "imagine"))}
      {!isRunning && <small className="muted">
        For lines rated poor{restockLoose ? " or loose" : ""}, the AI designs one picture that shows what the line means (one recurring person, one look), draws it and puts it in as the clip; the AI edit and the MP4 render move the camera over it. Your old scene stays as an alternative.
        {chosen ? ` ${chosen.licence} ${chosen.info.costNote}` : ""}
        {chosen && !chosen.info.configured ? ` Setup: ${chosen.info.setup}` : ""}
        {!models.some(m => m.info.configured) ? ` No picture model is set up. Free option: FLUX.1 schnell on Cloudflare. ${models.find(m => m.id === "cloudflare-flux-1-schnell")?.info.setup ?? ""}` : ""}
      </small>}
    </>;
  }

  function renderYoutubeClips() {
    if (!cut) return null;
    const count = cut.lines.filter(l => l.text.trim() && (l.fit === "poor" || (restockLoose && l.fit === "loose"))).length;
    const isRunning = cutJobs.some(j => j.status === "running" && j.kind === "ytclips");
    const blocked = cutJobs.some(j => j.status === "running" && ["imagine", "restock", "ytclips", "check", "auto"].includes(j.kind));
    return <>
      <div className="button-row">
        <button className="button secondary" disabled={!!busy || blocked || !count} onClick={() => youtubeClips()}>
          {isRunning ? "Finding YouTube clips…" : `Find YouTube clips for ${count} weak line${count === 1 ? "" : "s"}`}
        </button>
        <label className="check inline">
          <input type="checkbox" checked={ytCcOnly} onChange={e => setYtCcOnly(e.target.checked)} />
          <span>Creative Commons only</span>
        </label>
      </div>
      {renderLive(cutJobs.find(j => j.kind === "ytclips"))}
      {!isRunning && <small className="muted">For each weak line the AI searches YouTube, looks at each video&apos;s preview thumbnails (no full download), picks the moment that shows the line and downloads only that piece (a few seconds, 1080p). Lines where nothing fits are left alone. About 1 minute per line. Needs yt-dlp (Find footage online → Install).</small>}
    </>;
  }

  function detect() {
    if (!cut) return;
    if (cut.segments.some(s => s.description.trim() || s.narration.trim())
      && !confirm("Detecting scenes again replaces the current scenes, descriptions and narration. Continue?")) return;
    void start("detect", { sensitivity });
  }

  async function writeStory() {
    if (!cut) return;
    if (cut.segments.some(s => s.narration.trim()) && !confirm("Replace the current narration with a newly written story?")) return;
    setBusy("story");
    try {
      await ws.saveNow();
      const r = await aiApi.writeStory(project.id, { cutId: cut.id, style: cut.style, instructions: cut.instructions });
      editCut(c => {
        if (r.title && /^(Story \d+|Untitled story)$/.test(c.title)) c.title = r.title;
        for (const s of c.segments) {
          if (s.id in r.narrations) s.narration = r.narrations[s.id];
          s.skip = r.skips.includes(s.id);
        }
      }, `Wrote the story for “${cut.title}” with ${r.provider}`);
      notify(r.summary ? `Story written: ${r.summary}` : "Story written. Read it through and edit anything that doesn't fit the pictures.");
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  async function suggestCast() {
    if (!cut) return;
    if (cut.cast.length && !confirm("Replace the current cast with the AI's suggestion?")) return;
    setBusy("cast");
    try {
      await ws.saveNow();
      const r = await aiApi.suggestCast(project.id, cut.id);
      editCut(c => { c.cast = r.cast; }, `Suggested a cast for “${cut.title}” with ${r.provider}`);
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  async function matchScript() {
    if (!cut) return;
    if (cut.lines.length && !confirm("Rebuild the timeline from the script? Your line edits and scene picks will be replaced.")) return;
    setBusy("match");
    try {
      await ws.saveNow();
      const r = await aiApi.matchScript(project.id, cut.id);
      editCut(c => { c.lines = r.lines; }, `Matched scenes to the script of “${cut.title}” with ${r.provider}`);
      notify(r.notes);
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  function editLine(lineId: ID, fn: (l: StoryCutLine) => void, activity = "Edited the script timeline") {
    editCut(c => { const l = c.lines.find(x => x.id === lineId); if (l) fn(l); }, activity);
  }

  /** Puts the copied clip on this line; its old clip stays as an alternative. */
  function pasteClip(lineId: ID) {
    const clip = copiedClip;
    if (!clip || !cut?.segments.some(s => s.id === clip.sceneId)) { notify("The copied clip is no longer in this production."); return; }
    editLine(lineId, x => {
      if (x.sceneId === clip.sceneId) return;
      x.options = [...(x.sceneId ? [x.sceneId] : []), ...x.options.filter(o => o !== clip.sceneId && o !== x.sceneId)].slice(0, MAX_TAKES);
      x.sceneId = clip.sceneId; x.offset = clip.offset; x.fit = ""; delete x.fitNote;
    }, `Pasted the clip of line ${clip.lineNo}`);
  }

  function moveLine(index: number, dir: -1 | 1) {
    editCut(c => {
      const j = index + dir;
      if (j < 0 || j >= c.lines.length) return;
      [c.lines[index], c.lines[j]] = [c.lines[j], c.lines[index]];
    }, "Reordered script lines");
    notify(`Moved line ${index + 1} to place ${index + dir + 1}. Its text and clip moved together; nothing was removed.`);
  }

  /** Inserts an empty line after `index` and opens it, so it's clear the new line is the empty one. */
  /** Splits a line in two at the text cursor (or after its first sentence). The first part keeps the clip; the
   *  second becomes a new line right below with no clip yet, in the same planned scene. Other lines are untouched. */
  function splitLine(index: number) {
    const line = cut?.lines[index];
    if (!line) return;
    const text = line.text;
    let at = lineCaret.current.get(line.id) ?? -1;
    if (at <= 0 || at >= text.trim().length) at = (/[.!?…]["”']?\s+/.exec(text)?.index ?? -1) + 1;
    if (at <= 0) { notify("Click in the line's text where it should split, then press Split line."); return; }
    while (at < text.length && /[.!?…"”']/.test(text[at])) at++;
    const first = text.slice(0, at).trim(), rest = text.slice(at).trim();
    if (!first || !rest) { notify("Click in the line's text where it should split, then press Split line."); return; }
    const id = newId();
    editCut(c => {
      const x = c.lines.find(y => y.id === line.id);
      if (!x) return;
      x.text = first; x.fit = ""; delete x.fitNote; delete x.voiceRange;
      c.lines.splice(c.lines.indexOf(x) + 1, 0, { id, text: rest, sceneId: null, options: [], offset: 0, fit: "", query: "", stock: [] });
      for (const s of c.visualScenes) { const k = s.lineIds.indexOf(x.id); if (k >= 0) s.lineIds.splice(k + 1, 0, id); }
    }, `Split line ${index + 1}`);
    lineCaret.current.delete(line.id);
    notify(`Split line ${index + 1}: “${first}” keeps its clip; “${rest}” is the new line ${index + 2} and needs a clip.${cut?.voiceoverId ? " Match your voiceover to the lines again." : ""}`);
  }

  function addLineBelow(index: number) {
    const id = newId();
    editCut(x => { x.lines.splice(index + 1, 0, { id, text: "", sceneId: null, options: [], offset: 0, fit: "", query: "", stock: [] }); }, "Added a script line");
    if (openLineId) setOpenLineId(id);
    notify(`Added an empty line ${index + 2}. Later lines moved down one number (their clips stay with them). Type its narration, or Remove it.`);
  }

  function findStock() {
    if (!cut) return;
    const source = cut.onlineSource;
    // Lines showing scenes from the creator's own videos lose them: the search replaces every scene in this production.
    const ownLines = cut.lines.filter(l => {
      const seg = cut.segments.find(s => s.id === l.sceneId);
      const tags = seg ? project.assets.find(a => a.id === seg.assetId)?.tags ?? [] : null;
      return tags !== null && !["stock", "online-clip", "ai-image"].some(t => tags.includes(t));
    }).length;
    if (ownLines && !confirm(`Find clips again? ${ownLines} of your ${cut.lines.length} lines use scenes from your own uploaded videos. This search replaces them: every line gets a ${source === "youtube" ? "YouTube" : tools?.stock ?? "Pixabay"} clip instead, and the scenes and clip choices you made are removed from this ${noun.one}.\n\nYour uploaded videos are not deleted: they stay in the project and in Footage.\n\nTo keep your footage and use stock clips only where it is weak, press Cancel, switch back to “My own footage” and use “Replace weak clips with stock footage” instead.`)) return;
    if (!ownLines && cut.lines.length && !confirm(source === "youtube"
      ? "Find clips again? Every line is planned and searched on YouTube again."
      : "Find clips again? If the script hasn't changed, the lines stay and keep their clips (a clip whose file was removed is downloaded again). Your own files that match a line are added as alternatives, and “Check clips” picks the best one.")) return;
    if (source !== "pixabay" && !ytCcOnly && !confirm("YouTube clips from ordinary videos stay their owners' property. On a monetized channel they can bring Content ID claims (the owner takes that video's ad money) or a reused-content review. Each clip's notes record its source. Continue?")) return;
    void start("stock", { onlineSource: source, ccOnly: ytCcOnly });
  }

  /** Downloads another found clip for a line and puts it on the timeline. */
  async function chooseStock(lineId: ID, optionId: string) {
    if (!cut) return;
    setBusy(`line:${lineId}`);
    try {
      await ws.saveNow();
      const r = await aiApi.stockSwap(project.id, cut.id, lineId, optionId);
      ws.mutate(d => {
        const c = d.storyCuts.find(x => x.id === cut.id);
        const l = c?.lines.find(x => x.id === lineId);
        if (!c || !l) return;
        if (!d.assets.some(a => a.id === r.asset.id)) d.assets.push(r.asset);
        c.segments.push(r.segment);
        const old = l.sceneId;
        l.sceneId = r.segment.id;
        // The replaced clip stays on the line as "earlier clip", so one click brings it back.
        if (old) l.options = [old, ...l.options.filter(o => o !== old)].slice(0, 4);
        l.fit = ""; delete l.fitNote;
        c.updatedAt = nowIso();
      }, "Swapped a stock clip");
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  /** Puts an earlier clip of the line back (the current one becomes an earlier clip). */
  function backToClip(lineId: ID, segmentId: ID) {
    editLine(lineId, l => {
      const now = l.sceneId;
      l.sceneId = segmentId;
      l.options = [...(now ? [now] : []), ...l.options.filter(o => o !== segmentId && o !== now)].slice(0, 4);
      l.offset = 0; l.fit = ""; delete l.fitNote;
    }, "Went back to an earlier clip");
  }

  /** ✕ on a line's alternative: a found stock clip (not downloaded) or an earlier clip. An earlier clip that no
   *  line uses any more leaves the production; a downloaded stock clip / AI picture also leaves Assets. */
  function forgetAlternative(lineId: ID, kind: "stock" | "earlier", id: string) {
    if (!cut) return;
    if (kind === "stock") {
      editLine(lineId, l => { l.stock = l.stock.filter(o => o.id !== id); }, "Removed a clip suggestion from a line");
      return;
    }
    const seg = cut.segments.find(s => s.id === id);
    const usedElsewhere = cut.lines.some(l => l.id !== lineId && (l.sceneId === id || l.options.includes(id)));
    const ownScene = !!seg && cut.sources.some(src => src.assetId === seg.assetId);
    editCut(c => {
      const l = c.lines.find(x => x.id === lineId);
      if (l) l.options = l.options.filter(o => o !== id);
      if (seg && !usedElsewhere && !ownScene) c.segments = c.segments.filter(x => x.id !== id);
    }, "Removed an earlier clip from a line");
    if (seg && !usedElsewhere && !ownScene) ws.mutate(d => dropUnusedStock(d, [seg.assetId]));
  }

  async function searchLine(lineId: ID, kind: "video" | "photo") {
    if (!cut) return;
    const query = (lineQuery[lineId] ?? cut.lines.find(l => l.id === lineId)?.query ?? "").trim();
    if (!query) { notify("Type what you want to see, e.g. “woman laughing in the rain”."); return; }
    setBusy(`line:${lineId}`);
    try {
      await ws.saveNow();
      const r = await aiApi.stockSearch(project.id, cut.id, lineId, query, kind);
      editLine(lineId, l => { l.stock = r.options; l.query = r.query; }, "Searched stock clips for a line");
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  function moveSegment(index: number, dir: -1 | 1) {
    editCut(c => {
      const j = index + dir;
      if (j < 0 || j >= c.segments.length) return;
      [c.segments[index], c.segments[j]] = [c.segments[j], c.segments[index]];
    }, "Reordered story cut scenes");
  }

  /* ------------------------------------------------------------ helpers */

  function renderSegment(s: StoryCutSegment, i: number, c: StoryCut, library = false) {
    const len = segmentLength(s);
    const budget = wordBudget(len, c.voice.speed);
    const words = countWords(s.narration);
    const fit = words === 0 ? "" : words <= budget ? " ok" : words <= Math.ceil(budget * 1.3) ? " warn" : " over";
    const source = c.sources.length > 1 ? assetById(project, s.assetId)?.name : null;
    return (
      <div key={s.id} className={`scene-cut${s.skip ? " skipped" : ""}`}>
        <div className="scene-cut-media">
          {previewId === s.id
            ? <video className="scene-cut-video" src={`${fileUrl(project.id, s.assetId)}#t=${s.start.toFixed(2)},${s.end.toFixed(2)}`} controls autoPlay preload="metadata" />
            : (
              <button type="button" className="scene-cut-frames" onClick={() => setPreviewId(s.id)} title="Play this scene">
                {s.frames.map(f => (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img key={f} src={frameUrl(project.id, f)} alt="" loading="lazy" />
                ))}
                {!s.frames.length && <span className="muted">▷ Play</span>}
              </button>
            )}
          <small className="muted">#{i + 1} · {formatTime(s.start)}–{formatTime(s.end)} · {len.toFixed(1)} s{source ? ` · ${source}` : ""}</small>
          <div className="row-actions">
            {!library && <>
              <button className="tiny-button" disabled={i === 0} onClick={() => moveSegment(i, -1)} aria-label="Move up">↑</button>
              <button className="tiny-button" disabled={i === c.segments.length - 1} onClick={() => moveSegment(i, 1)} aria-label="Move down">↓</button>
              <label className="check inline"><input type="checkbox" checked={!s.skip} onChange={e => editSegment(s.id, x => { x.skip = !e.target.checked; })} /><span>Use</span></label>
            </>}
            {previewId === s.id && <button className="tiny-button" onClick={() => setPreviewId(null)} title="Stop the video and show the picture again">✕ Close video</button>}
          </div>
        </div>
        <div className="scene-cut-text">
          <label>ON SCREEN
            <textarea className="field textarea-small" value={s.description} placeholder="Who is on screen, what they do, the mood…"
              onChange={e => editSegment(s.id, x => { x.description = e.target.value; }, "Edited story cut scene descriptions")} />
          </label>
          {!library && (
            <label>
              <span className="label-row">NARRATION <span className={`budget${fit}`} title="Words that fit this scene at the chosen voice speed">{words}/{budget} words</span></span>
              <textarea className="field textarea-small" value={s.narration} placeholder={s.skip ? "Skipped" : "Leave empty for a pause"}
                onChange={e => editSegment(s.id, x => { x.narration = e.target.value; }, "Edited story cut narration")} />
            </label>
          )}
        </div>
      </div>
    );
  }

  function renderThumb(seg: StoryCutSegment | undefined) {
    if (!seg?.frames[0]) return <span className="muted">No scene</span>;
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={frameUrl(project.id, seg.frames[0])} alt="" loading="lazy" />;
  }

  /** Plays only the part of the clip the line uses, and stops at its end (replay starts it again). */
  function renderPiece(seg: StoryCutSegment, piece: { from: number; to: number }, cutId: ID, line: StoryCutLine) {
    const from = seg.start + piece.from, to = Math.min(seg.end, seg.start + piece.to);
    const voiced = !!line.text.trim();
    return (
      <video key={`${seg.id}-${from}-${to}`} className="scene-cut-video" src={`${fileUrl(project.id, seg.assetId)}#t=${from.toFixed(2)},${to.toFixed(2)}`} controls autoPlay preload="metadata"
        title={voiced ? "Plays with the line's voice (as in the edit: the voice starts 0.15 s in)" : undefined}
        onTimeUpdate={e => { const v = e.currentTarget; if (v.currentTime >= to - 0.03) { v.pause(); v.currentTime = to; } }}
        onPlay={e => {
          const v = e.currentTarget;
          if (v.currentTime >= to - 0.05 || v.currentTime < from - 0.5) v.currentTime = from;
          if (voiced) lineVoice(cutId, line.id, v.currentTime - from - 0.15);
        }}
        onPause={() => { if (voiced) stopLineVoice(); }}
        onSeeked={e => { const v = e.currentTarget; if (voiced && !v.paused) lineVoice(cutId, line.id, v.currentTime - from - 0.15); }} />
    );
  }

  /** ▶ Listen: the line's voice alone (also for pictures, which have no player). */
  function renderListen(cutId: ID, line: StoryCutLine) {
    if (!line.text.trim()) return null;
    return <button type="button" className="tiny-button" onClick={() => lineVoice(cutId, line.id)} title="Play this line's voice (made locally the first time, then reused by the edit)">🔊 Listen</button>;
  }

  function renderLine(l: StoryCutLine, i: number, c: StoryCut) {
    const seg = c.segments.find(s => s.id === l.sceneId);
    const words = countWords(l.text);
    const speak = speakSeconds(l.text, c.voice.speed);
    const len = seg ? segmentLength(seg) : 0;
    const piece = linePiece(l.offset, len, l.text, c.voice.speed);
    const fit = !seg || !words ? "" : !piece.overruns ? " ok" : speak <= len * 1.5 ? " warn" : " over";
    const nudge = (d: number) => editLine(l.id, x => { x.offset = linePiece(piece.from + d, len, x.text, c.voice.speed).from; }, "Moved a clip's start");
    const alternatives = l.options.filter(o => o !== l.sceneId).map(o => c.segments.find(s => s.id === o)).filter((s): s is StoryCutSegment => !!s);
    const info = takeInfo(seg);
    return (
      <div key={l.id} className="scene-cut">
        <div className="scene-cut-media">
          {seg && previewId === l.id && !info.isImage
            ? renderPiece(seg, piece, c.id, l)
            : <button type="button" className="scene-cut-frames" onClick={() => (!seg ? setPickLineId(l.id) : info.isImage ? setFullView(seg) : setPreviewId(l.id))} title={!seg ? "Choose a scene" : info.isImage ? "Show the picture full size" : "Play the part used for this line"}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {seg ? <img src={info.isImage ? fileUrl(project.id, seg.assetId) : stillUrl(project.id, seg.assetId, seg.start + piece.from)} alt="" loading="lazy" onError={e => { const k = seg.frames[0] && frameUrl(project.id, seg.frames[0]); if (k && !e.currentTarget.src.endsWith(k)) e.currentTarget.src = k; }} /> : renderThumb(seg)}
                {seg && renderKindBadge(info.isImage)}
              </button>}
          <small className="muted">{seg ? `${info.isImage ? "Picture" : "Video"} · ${info.source}${info.date ? ` · ${info.date}` : ""}${info.isImage ? "" : ` · uses ${piece.from.toFixed(1)}–${piece.to.toFixed(1)} s of ${len.toFixed(1)} s`}` : "No scene chosen"}
            {renderListen(c.id, l)}
            {l.fit && <span className={`fit-badge ${l.fit}`} title={l.fitNote ? `The AI's verdict after looking at this clip's frames. ${l.fitNote}` : "The AI's verdict after looking at this clip's frames"}>{FIT_LABEL[l.fit]}</span>}</small>
          {l.fit && l.fitNote && <small className="muted scene-desc" title={l.fitNote}>{l.fitNote}</small>}
          {seg?.description && <small className="muted scene-desc" title={seg.description}>{seg.description}</small>}
          <div className="row-actions">
            {seg && <button className="tiny-button" onClick={() => setFullView(seg)} title="Show it big">⤢ Full view</button>}
            <button className="tiny-button" onClick={() => setPickLineId(l.id)}>Choose scene…</button>
            {seg && !info.isImage && <>
              <button className="tiny-button" disabled={piece.from <= 0} onClick={() => nudge(-NUDGE)} title={`Start ${NUDGE} s earlier in the scene`}>◀ Earlier</button>
              <button className="tiny-button" disabled={piece.from >= linePiece(len, len, l.text, c.voice.speed).from} onClick={() => nudge(NUDGE)} title={`Start ${NUDGE} s later in the scene`}>Later ▶</button>
            </>}
            {previewId === l.id && <button className="tiny-button" onClick={() => setPreviewId(null)} title="Stop the video and show the picture again">✕ Close video</button>}
          </div>
        </div>
        <div className="scene-cut-text">
          <label>
            <span className="label-row">LINE {i + 1}<span className={`budget${fit}`} title="Speaking time vs. scene length. The video follows the voice; a line longer than its scene runs on past the scene's cut.">{speak.toFixed(1)} s{seg ? ` / ${len.toFixed(1)} s scene` : ""}</span></span>
            <textarea className="field textarea-small" value={l.text} onChange={e => editLine(l.id, x => { x.text = e.target.value; x.fit = ""; })} onSelect={e => lineCaret.current.set(l.id, e.currentTarget.selectionStart)} />
          </label>
          <div className="row-actions">
            <button className="tiny-button" disabled={i === 0} onClick={() => moveLine(i, -1)} title="Move this line (text and clip) one place earlier" aria-label="Move this line earlier">↑ Earlier</button>
            <button className="tiny-button" disabled={i === c.lines.length - 1} onClick={() => moveLine(i, 1)} title="Move this line (text and clip) one place later" aria-label="Move this line later">↓ Later</button>
            <button className="tiny-button" title="Insert a new, empty narration line after this one (all later lines move down one number)" onClick={() => addLineBelow(i)}>+ New line below</button>
            <button className="tiny-button" title="Split this line in two where the text cursor is (or after its first sentence). The first part keeps the clip; the rest becomes a new line below" onClick={() => splitLine(i)}>✂ Split line</button>
            <button className="tiny-button danger-text" onClick={() => removeLine(l)}>Remove</button>
          </div>
        </div>
          {alternatives.length > 0 && (
            <div className="takes">
              <span className="field-label">OTHER TAKES FOR THIS LINE ({alternatives.length}) · CLICK ONE TO USE IT</span>
              <div className="takes-grid">
                {alternatives.map(a => {
                  const t = takeInfo(a);
                  const src = takeThumb(a);
                  return (
                    <div key={a.id} className="take">
                      <button type="button" className="take-img" title={`Use this ${t.isImage ? "picture" : "video"} for line ${i + 1}`}
                        onClick={() => editLine(l.id, x => { x.options = [...(x.sceneId ? [x.sceneId] : []), ...x.options.filter(o => o !== a.id && o !== x.sceneId)].slice(0, MAX_TAKES); x.sceneId = a.id; x.offset = 0; x.fit = ""; }, "Changed a line's clip")}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        {src ? <img src={src} alt="" loading="lazy" /> : <span className="muted">No preview</span>}
                        {renderKindBadge(t.isImage)}
                      </button>
                      <div className="take-meta">
                        <small className="muted">{t.source}{t.date ? ` · ${t.date}` : ""}</small>
                        <button type="button" className="tiny-button" onClick={() => setFullView(a)} title="Show it big" aria-label="Full view">⤢</button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
      </div>
    );
  }

  /** Which of a line's found clips is on the timeline (matched by its stock page link in the asset notes). */
  function chosenStockId(l: StoryCutLine, c: StoryCut): string | null {
    const seg = c.segments.find(s => s.id === l.sceneId);
    const asset = seg ? assetById(project, seg.assetId) : undefined;
    return asset ? l.stock.find(o => o.pageUrl && asset.notes.includes(o.pageUrl))?.id ?? null : null;
  }

  function renderStockLine(l: StoryCutLine, i: number, c: StoryCut) {
    const anyLineJob = cutJobs.some(j => j.status === "running" && ["stock", "check", "restock", "imagine", "ytclips"].includes(j.kind));
    const seg = c.segments.find(s => s.id === l.sceneId);
    const words = countWords(l.text);
    const speak = words / (2.4 * c.voice.speed) + 0.5;
    const len = seg ? segmentLength(seg) : 0;
    const isPhoto = seg ? assetById(project, seg.assetId)?.kind === "image" : false;
    const fit = !seg || !words || isPhoto ? "" : speak <= len ? " ok" : speak <= len * 1.5 ? " warn" : " over";
    const chosen = chosenStockId(l, c);
    const lineBusy = busy === `line:${l.id}`;
    const piece = linePiece(l.offset, len, l.text, c.voice.speed);
    return (
      <div key={l.id} className="scene-cut">
        <div className="scene-cut-media">
          {seg && previewId === l.id && !isPhoto
            ? renderPiece(seg, piece, c.id, l)
            : <button type="button" className="scene-cut-frames" onClick={() => seg && (isPhoto ? setFullView(seg) : setPreviewId(l.id))} title={seg ? (isPhoto ? "Show the picture full size (it gets a slow zoom in the video)" : "Play this clip") : "No clip yet"}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {seg ? (() => { const src = takeThumb(seg); return src ? <img src={src} alt="" loading="lazy" /> : renderThumb(seg); })() : renderThumb(seg)}
                {seg && renderKindBadge(isPhoto)}
              </button>}
          <small className="muted">{seg ? `${isPhoto ? "Picture" : `Video · ${len.toFixed(1)} s`} · ${takeInfo(seg).source}${l.query ? ` · “${l.query}”` : ""}` : "No clip yet"}
            {seg && <button type="button" className="tiny-button" onClick={() => setFullView(seg)} title="Show it big">⤢ Full view</button>}
            {renderListen(c.id, l)}</small>
          {l.stock.length > 0 && (
            <div className="alt-row" aria-label="Other clips found">
              {l.stock.filter(o => o.id !== chosen).map(o => (
                <span key={o.id} className="alt-item">
                  <button type="button" className="alt-thumb" disabled={!!busy} title={`Use this ${o.kind}${o.duration ? ` (${o.duration} s)` : ""} by ${o.author}`}
                    onClick={() => void chooseStock(l.id, o.id)}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={frameUrl(project.id, o.thumb)} alt="" loading="lazy" />
                  </button>
                  <button type="button" className="alt-x" disabled={!!busy} title="Doesn't fit: remove this suggestion" aria-label="Remove this suggestion" onClick={() => forgetAlternative(l.id, "stock", o.id)}>✕</button>
                </span>
              ))}
            </div>
          )}
          {l.options.some(o => o !== l.sceneId && c.segments.some(x => x.id === o)) && (
            <div className="alt-row" aria-label="Earlier clips of this line">
              <small className="muted">Earlier:</small>
              {l.options.filter(o => o !== l.sceneId).map(o => c.segments.find(x => x.id === o)).filter((x): x is StoryCutSegment => !!x).map(x => (
                <span key={x.id} className="alt-item">
                  <button type="button" className="alt-thumb" disabled={!!busy} title={`Go back to this clip (${takeInfo(x).source})`} onClick={() => backToClip(l.id, x.id)}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {(() => { const src = takeThumb(x); return src ? <img src={src} alt="" loading="lazy" /> : renderThumb(x); })()}
                  </button>
                  <button type="button" className="alt-x" disabled={!!busy} title="Doesn't fit: remove it from this line" aria-label="Remove this earlier clip" onClick={() => forgetAlternative(l.id, "earlier", x.id)}>✕</button>
                </span>
              ))}
            </div>
          )}
          <div className="stock-search">
            <input className="field" aria-label="Search stock clips" value={lineQuery[l.id] ?? l.query} placeholder="Search other clips…"
              onChange={e => setLineQuery(q => ({ ...q, [l.id]: e.target.value }))}
              onKeyDown={e => { if (e.key === "Enter") void searchLine(l.id, "video"); }} />
            <button className="tiny-button" disabled={!!busy} onClick={() => void searchLine(l.id, "video")}>{lineBusy ? "…" : "Videos"}</button>
            <button className="tiny-button" disabled={!!busy} onClick={() => void searchLine(l.id, "photo")}>Photos</button>
          </div>
          <div className="row-actions">
            {c.segments.length > 0 && <button className="tiny-button" title="Pick any clip of this production yourself: every video's scenes, grouped by video" onClick={() => setPickLineId(l.id)}>Choose scene…</button>}
            {c.onlineSource !== "pixabay" && <button className="tiny-button" disabled={!!busy || anyLineJob} title="Find a few seconds of YouTube that show this line" onClick={() => youtubeClips([l.id])}>From YouTube</button>}
          </div>
          <div className="row-actions">
            {l.sceneId && <button className="tiny-button" title="Copy this clip (and its start second) to paste it on another line" onClick={() => { setCopiedClip({ sceneId: l.sceneId!, offset: l.offset, lineNo: i + 1 }); notify(`Copied the clip of line ${i + 1}. Open another line and press “Paste clip”.`); }}>{copiedClip?.sceneId === l.sceneId ? "Copied ✓" : "Copy clip"}</button>}
            {copiedClip && copiedClip.sceneId !== l.sceneId && <button className="tiny-button" title="Use the copied clip on this line (its current clip stays as an alternative)" onClick={() => pasteClip(l.id)}>Paste clip from line {copiedClip.lineNo}</button>}
          </div>
          {renderLinePicture(l, anyLineJob)}
        </div>
        <div className="scene-cut-text">
          <label>
            <span className="label-row">LINE {i + 1}<span className={`budget${fit}`} title="Speaking time vs. clip length. A long line holds the clip's last frame.">{speak.toFixed(1)} s{seg && !isPhoto ? ` / ${len.toFixed(1)} s clip` : ""}</span></span>
            <textarea className="field textarea-small" value={l.text} onChange={e => editLine(l.id, x => { x.text = e.target.value; x.fit = ""; })} onSelect={e => lineCaret.current.set(l.id, e.currentTarget.selectionStart)} />
          </label>
          <div className="row-actions">
            <button className="tiny-button" disabled={i === 0} onClick={() => moveLine(i, -1)} title="Move this line (text and clip) one place earlier" aria-label="Move this line earlier">↑ Earlier</button>
            <button className="tiny-button" disabled={i === c.lines.length - 1} onClick={() => moveLine(i, 1)} title="Move this line (text and clip) one place later" aria-label="Move this line later">↓ Later</button>
            <button className="tiny-button" title="Insert a new, empty narration line after this one (all later lines move down one number)" onClick={() => addLineBelow(i)}>+ New line below</button>
            <button className="tiny-button" title="Split this line in two where the text cursor is (or after its first sentence). The first part keeps the clip; the rest becomes a new line below" onClick={() => splitLine(i)}>✂ Split line</button>
            <button className="tiny-button danger-text" onClick={() => removeLine(l)}>Remove</button>
          </div>
        </div>
      </div>
    );
  }

  /** "Video by X on Pixabay: url" (and YouTube sources) for every clip on the timeline, for the YouTube description. */
  function stockCredits(c: StoryCut): string {
    const used = new Set(c.lines.map(l => l.sceneId).filter(Boolean));
    const out: string[] = [];
    for (const seg of c.segments.filter(s => used.has(s.id))) {
      const a = assetById(project, seg.assetId);
      const m = a && /^(Video|Photo) by (.+?) on (Pixabay|Pexels): (\S+)/.exec(a.notes);
      if (m) out.push(`${m[1]} by ${m[2]} on ${m[3]}: ${m[4]}`);
      // YouTube pieces: "… s from “title” by author (url&t=…s), …"
      const y = a?.tags.includes("youtube") ? /from “(.+?)” by (.+?) \((https:\/\/www\.youtube\.com\/\S+?)\)/.exec(a.notes) : null;
      if (y) out.push(`Clip from “${y[1]}” by ${y[2]}: ${y[3]}`);
    }
    return [...new Set(out)].join("\n");
  }

  /** Choose a scene for a line in two steps: first the video, then only that video's scenes. */
  function renderScenePicker(c: StoryCut) {
    const line = c.lines.find(l => l.id === pickLineId);
    if (!line) return null;
    const close = () => { setPickLineId(null); setPickVideoId(null); setPickDelete(null); setPickDropScenes(null); setPickSearch(""); };
    const usedElsewhere = new Set(c.lines.filter(l => l.id !== line.id && l.sceneId).map(l => l.sceneId));
    const videos: { assetId: ID; scenes: StoryCutSegment[] }[] = [];
    for (const s of c.segments) {
      const v = videos.find(x => x.assetId === s.assetId);
      if (v) v.scenes.push(s); else videos.push({ assetId: s.assetId, scenes: [s] });
    }
    const currentVideo = c.segments.find(s => s.id === line.sceneId)?.assetId ?? null;
    const videoId = videos.length === 1 ? videos[0].assetId : pickVideoId;
    const video = videos.find(v => v.assetId === videoId);
    const name = (assetId: ID) => assetById(project, assetId)?.name ?? "Missing file";
    // A clip that is a line's current picture/video can't be deleted here (the line would lose it).
    const onLine = new Map<ID, number>();
    c.lines.forEach((l, i) => { const a = c.segments.find(s => s.id === l.sceneId)?.assetId; if (a && !onLine.has(a)) onLine.set(a, i + 1); });
    const deleteTicked = () => {
      if (!pickDelete?.size) return;
      const ids = [...pickDelete].filter(a => !onLine.has(a));
      if (!confirm(`Delete ${ids.length} clip${ids.length === 1 ? "" : "s"} from this ${noun}?\n\nThey leave every line's other takes. Downloaded stock clips and AI pictures are also deleted from Assets (their files go); your own videos stay in Assets.`)) return;
      editCut(x => {
        const gone = new Set(x.segments.filter(s => ids.includes(s.assetId)).map(s => s.id));
        x.segments = x.segments.filter(s => !gone.has(s.id));
        x.sources = x.sources.filter(s => !ids.includes(s.assetId));
        for (const l of x.lines) l.options = l.options.filter(o => !gone.has(o));
      }, `Deleted ${ids.length} clips from a ${noun}`);
      ws.mutate(d => dropUnusedStock(d, ids));
      setPickDelete(null);
      notify(`Deleted ${ids.length} clip${ids.length === 1 ? "" : "s"}.`);
    };
    const sceneOnLine = new Map<ID, number>();
    c.lines.forEach((l, i) => { if (l.sceneId && !sceneOnLine.has(l.sceneId)) sceneOnLine.set(l.sceneId, i + 1); });
    const dropTickedScenes = () => {
      const ids = [...(pickDropScenes ?? [])].filter(id => !sceneOnLine.has(id));
      if (!ids.length || !video) return;
      const left = video.scenes.filter(s => !ids.includes(s.id)).length;
      if (!confirm(`Remove ${ids.length} scene${ids.length === 1 ? "" : "s"} from this ${noun}?\n\nThey disappear from the picker and from every line's earlier clips.${left ? "" : " That is every scene of this video: a downloaded stock clip or AI picture also leaves Assets; your own videos stay in Assets."}`)) return;
      editCut(x => {
        x.segments = x.segments.filter(s => !ids.includes(s.id));
        for (const l of x.lines) l.options = l.options.filter(o => !ids.includes(o));
        if (!left) x.sources = x.sources.filter(s => s.assetId !== video.assetId);
      }, `Removed ${ids.length} scenes from a ${noun}`);
      if (!left) { ws.mutate(d => dropUnusedStock(d, [video.assetId])); setPickVideoId(null); }
      setPickDropScenes(null);
      notify(`Removed ${ids.length} scene${ids.length === 1 ? "" : "s"}.`);
    };
    /** Scene detection on this one video; new scenes are added after the ones it already has (those stay, lines use them). */
    const findAllScenes = async () => {
      if (!video) return;
      setBusy(`scenes:${video.assetId}`);
      try {
        await ws.saveNow();
        const found = await aiApi.videoScenes(project.id, c.id, video.assetId, sensitivity);
        // A found scene that mostly overlaps one we have is the same moment: keep ours. A clip spanning the whole
        // video (an own clip added as one piece) isn't a scene, so it never hides the scenes inside it.
        const whole = Math.max(0, ...found.map(f => f.end));
        const have = video.scenes.filter(h => !(h.start <= 0.5 && h.end >= whole - 1 && found.length > 1));
        const fresh = found.filter(f => !have.some(h => Math.min(h.end, f.end) - Math.max(h.start, f.start) > 0.6 * Math.min(h.end - h.start, f.end - f.start)));
        if (fresh.length) editCut(x => { x.segments.push(...fresh); }, `Found ${fresh.length} scenes in a video`);
        notify(fresh.length ? `Found ${found.length} scenes; added ${fresh.length} new.` : `Found ${found.length} scenes; you already had them all.`);
      } catch (e) {
        notify(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy("");
      }
    };
    const videoAsset = video ? assetById(project, video.assetId) : undefined;
    const choose = (s: StoryCutSegment) => {
      editLine(line.id, x => {
        if (x.sceneId === s.id) return;
        x.options = [...(x.sceneId ? [x.sceneId] : []), ...x.options.filter(o => o !== s.id && o !== x.sceneId)].slice(0, MAX_TAKES);
        x.sceneId = s.id; x.offset = 0; x.fit = "";
      }, "Changed a line's scene");
      close();
    };
    const catOf = (assetId: ID) => { const a = assetById(project, assetId); return a ? pickCategory(a) : "other"; };
    const q = pickSearch.trim().toLowerCase();
    const shown = videos.filter(v => { const a = assetById(project, v.assetId); return !q || `${a?.name ?? ""} ${a?.tags.join(" ") ?? ""}`.toLowerCase().includes(q); });
    const catCounts = new Map<string, number>();
    for (const v of shown) catCounts.set(catOf(v.assetId), (catCounts.get(catOf(v.assetId)) ?? 0) + 1);
    const renderVideoCard = (v: { assetId: ID; scenes: StoryCutSegment[] }) => {
              const used = v.scenes.filter(s => usedElsewhere.has(s.id)).length;
              const line = onLine.get(v.assetId);
              const ticked = !!pickDelete?.has(v.assetId);
              return (
                <button key={v.assetId} type="button" disabled={!!pickDelete && !!line} title={pickDelete && line ? `On line ${line}: change that line's clip first` : undefined}
                  className={`scene-pick${pickDelete ? ticked ? " selected" : "" : v.assetId === currentVideo ? " selected" : ""}`}
                  onClick={() => pickDelete ? setPickDelete(d => { const n = new Set(d); if (n.has(v.assetId)) n.delete(v.assetId); else n.add(v.assetId); return n; }) : setPickVideoId(v.assetId)}>
                  {pickDelete && <span className="asset-check" aria-hidden="true">{ticked ? "✓" : ""}</span>}
                  {renderThumb(v.scenes[0])}
                  <small><b title={name(v.assetId)}>{name(v.assetId)}</b></small>
                  <small className="muted">{v.scenes.length} scene{v.scenes.length === 1 ? "" : "s"}{line ? ` · on line ${line}` : used ? ` · ${used} used` : ""}{v.assetId === currentVideo ? " · this line's video" : ""}</small>
                </button>
              );
    };
    return (
      <Modal title={video ? `Choose a scene · ${name(video.assetId)}` : "Choose a video for this line"} onClose={close} wide>
        <p className="small">“{line.text || "(empty line)"}”</p>
        {!video ? (<>
          <div className="button-row picker-select-bar">
            {pickDelete
              ? <>
                  <strong>{pickDelete.size} ticked</strong>
                  <button type="button" className="tiny-button" onClick={() => setPickDelete(new Set(videos.map(v => v.assetId).filter(a => !onLine.has(a))))}>Tick all not on a line</button>
                  <button type="button" className="button secondary danger-text" disabled={!pickDelete.size} onClick={deleteTicked}>Delete {pickDelete.size || ""} ticked</button>
                  <button type="button" className="tiny-button" onClick={() => setPickDelete(null)}>Done</button>
                </>
              : <button type="button" className="tiny-button" onClick={() => setPickDelete(new Set())}>Select clips to delete</button>}
          </div>
          {videos.length > 8 && <input className="field picker-search" type="search" placeholder="Search videos and pictures by name or tag…" value={pickSearch} onChange={e => setPickSearch(e.target.value)} />}
          <div className="chip-select picker-categories" role="radiogroup" aria-label="Category">
            <button type="button" className={`chip${pickCat === "all" ? " on" : ""}`} aria-pressed={pickCat === "all"} onClick={() => setPickCat("all")}>All {shown.length}</button>
            {PICK_CATEGORIES.filter(k => catCounts.get(k.key)).map(k => (
              <button key={k.key} type="button" className={`chip${pickCat === k.key ? " on" : ""}`} aria-pressed={pickCat === k.key} onClick={() => setPickCat(k.key)}>{k.label} {catCounts.get(k.key)}</button>
            ))}
          </div>
          {!shown.length && <EmptyState>Nothing matches that search.</EmptyState>}
          {pickCat === "all"
            ? <div className="picker-sections">
                {PICK_CATEGORIES.filter(k => catCounts.get(k.key)).map(k => (
                  <section key={k.key}>
                    <h4 className="picker-section-title">{k.label} <small className="muted">{catCounts.get(k.key)}</small></h4>
                    <div className="scene-picker">{shown.filter(v => catOf(v.assetId) === k.key).map(renderVideoCard)}</div>
                  </section>
                ))}
              </div>
            : <div className="scene-picker">{shown.filter(v => catOf(v.assetId) === pickCat).map(renderVideoCard)}</div>}
        </>) : (
          <>
            <div className="button-row picker-select-bar">
              {videos.length > 1 && <button type="button" className="tiny-button" onClick={() => { setPickVideoId(null); setPickDropScenes(null); }}>← All videos ({videos.length})</button>}
              {pickDropScenes
                ? <>
                    <strong>{pickDropScenes.size} ticked</strong>
                    <button type="button" className="tiny-button" onClick={() => setPickDropScenes(new Set(video.scenes.map(s => s.id).filter(id => !sceneOnLine.has(id))))}>Tick all not on a line</button>
                    <button type="button" className="tiny-button" onClick={() => setPickDropScenes(new Set())}>Untick all</button>
                    <button type="button" className="button secondary danger-text" disabled={!pickDropScenes.size} onClick={dropTickedScenes}>Delete {pickDropScenes.size || ""} ticked</button>
                    <button type="button" className="tiny-button" onClick={() => setPickDropScenes(null)}>Done</button>
                  </>
                : <>
                    {videoAsset?.kind === "video" && <button type="button" className="tiny-button" disabled={!!busy} title="Find every scene of this video (scene detection on this computer: about 1–2 minutes per minute of video, the first time; then saved)" onClick={() => void findAllScenes()}>{busy === `scenes:${video.assetId}` ? "Finding scenes…" : "Find all scenes"}</button>}
                    <button type="button" className="tiny-button danger-text" title="Tick the scenes you don't need and delete them from this production (the video file stays in Assets)" onClick={() => setPickDropScenes(new Set())}>Delete scenes…</button>
                  </>}
            </div>
            <div className="scene-picker">
              {[...video.scenes].sort((a, b) => a.start - b.start).map(s => {
                const on = sceneOnLine.get(s.id);
                const ticked = !!pickDropScenes?.has(s.id);
                return (
                  <button key={s.id} type="button" disabled={!!pickDropScenes && !!on} title={pickDropScenes && on ? `On line ${on}: change that line's clip first` : undefined}
                    className={`scene-pick${pickDropScenes ? ticked ? " selected" : "" : s.id === line.sceneId ? " selected" : ""}`}
                    onClick={() => pickDropScenes ? setPickDropScenes(d => { const n = new Set(d); if (n.has(s.id)) n.delete(s.id); else n.add(s.id); return n; }) : choose(s)}>
                    {pickDropScenes && <span className="asset-check" aria-hidden="true">{ticked ? "✓" : ""}</span>}
                    {renderThumb(s)}
                    <small><b>{formatTime(s.start)}</b> · {segmentLength(s).toFixed(1)} s{on ? ` · on line ${on}` : usedElsewhere.has(s.id) ? " · used" : ""}</small>
                    <small className="muted">{s.description || "No description"}</small>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </Modal>
    );
  }

  /** How long a job has run (live) or took, as m:ss / h:mm:ss. */
  function elapsed(j: StoryJobView): string {
    const ms = Math.max(0, (j.finishedAt ? Date.parse(j.finishedAt) : now) - Date.parse(j.createdAt));
    const s = Math.round(ms / 1000);
    return s >= 3600 ? `${Math.floor(s / 3600)}:${formatTime(s % 3600).padStart(5, "0")}` : formatTime(s);
  }

  const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  /** Live status line for a running job: elapsed time + current step. */
  function renderLive(j: StoryJobView | undefined) {
    if (j?.status === "failed") return <div className="job-failed"><p className="small error-text">Last run failed after {elapsed(j)}: {j.error}</p>{renderResume(j)}</div>;
    if (j?.status !== "running") return null;
    return (
      <div className="find-progress button-row">
        <p className="small"><span className="elapsed">⏱ {elapsed(j)}</span> {j.progress ?? "Starting…"}</p>
        <button className="tiny-button" disabled={j.cancelRequested} onClick={() => void cancelJob(j.id)}>{j.cancelRequested ? "Cancelling…" : "Cancel"}</button>
      </div>
    );
  }

  function renderJob(j: StoryJobView) {
    return (
      <div key={j.id} className={`gen-card ${j.status}`}>
        <div className="gen-head">
          <span className={`status-pill ${j.status}`}>{j.status === "running" ? j.cancelRequested ? "Cancelling" : "Running" : j.status === "succeeded" ? "Done" : j.status === "cancelled" ? "Cancelled" : "Failed"}</span>
          <small className="muted">{KIND_LABEL[j.kind]}</small>
          <small className="muted job-time" title={`Started ${new Date(j.createdAt).toLocaleString()}`}>
            {j.status === "running" ? `⏱ ${elapsed(j)} so far` : `took ${elapsed(j)}`} · started {clock(j.createdAt)}
          </small>
        </div>
        {j.status === "running" && <p className="small">{j.progress ?? "Working…"}</p>}
        {j.activityLog.length > 0 && (
          <details className="job-activity" open={j.status === "running"}>
            <summary>Activity log ({j.activityLog.length})</summary>
            <ol>
              {j.activityLog.slice(-40).map((entry, index) => (
                <li key={`${entry.at}-${index}`}><time>{clock(entry.at)}</time>{entry.message}</li>
              ))}
            </ol>
          </details>
        )}
        {j.error && <p className="error-text small">{j.error}</p>}
        {j.notes && j.status !== "running" && <p className="muted small">{j.notes}</p>}
        {j.status === "running" && <button className="tiny-button" disabled={j.cancelRequested} onClick={() => void cancelJob(j.id)}>{j.cancelRequested ? "Cancelling…" : "Cancel"}</button>}
        {renderResume(j)}
      </div>
    );
  }

  /* ------------------------------------------------------------- view */

  const toolsNote = tools && !tools.ok ? <div className="setup-note"><strong>One-time setup:</strong><p>{tools.error}</p></div> : null;
  const toolsPill = tools ? <span className={`connection-pill${tools.ok ? " ok" : " warn"}`}>{tools.ok ? "ffmpeg ready" : "ffmpeg missing"}</span> : null;

  function renderProductionCard(c: StoryCut) {
    const cJobs = jobs.filter(j => j.cutId === c.id);
    const runningJob = cJobs.find(j => j.status === "running");
    const fromFootage = c.mode === "story";
    const at = PRODUCTION_STEPS.find(s => s.id === currentStep(stepStates(project, c, wasEdited(c))));
    return (
      <button key={c.id} type="button" className="production-card" onClick={() => openProduction(c.id)}>
        <span className="eyebrow">{fromFootage ? "STARTED FROM FOOTAGE" : `AT STEP · ${(at?.label ?? "").toUpperCase()}`}</span>
        <b className="production-name">{c.title || "Untitled"}</b>
        <small className="muted">{fromFootage ? `${c.segments.length} scene${c.segments.length === 1 ? "" : "s"}` : `${c.lines.length} line${c.lines.length === 1 ? "" : "s"} · ${linesWithClip(c).length} with a clip`}
          {c.outputAssetIds.length ? ` · ${c.outputAssetIds.length} render${c.outputAssetIds.length === 1 ? "" : "s"}` : ""}</small>
        <small className="muted">Changed {new Date(c.updatedAt).toLocaleDateString()}</small>
        {runningJob && <small className="production-running">● {KIND_LABEL[runningJob.kind]}…</small>}
      </button>
    );
  }

  function renderCreate() {
    return (
      <Modal title={`New ${noun.one}`} onClose={() => setCreating(false)}>
        <form className="stack" onSubmit={e => { e.preventDefault(); createProduction(); }}>
          <label>TITLE
            <input className="field" autoFocus value={newTitle} onChange={e => setNewTitle(e.target.value)} placeholder={`e.g. How to ruin your own day in 30 seconds`} />
          </label>
          <span className="field-label">HOW DO YOU START?</span>
          <div className="start-choice" role="radiogroup" aria-label="How do you start?">
            <button type="button" role="radio" aria-checked={newFrom === "script"} className={`start-option${newFrom === "script" ? " on" : ""}`} onClick={() => setNewFrom("script")}>
              <b>Start from a script</b>
              <small>You write the narration. Wonderboy plans the edit, records the voice, finds a clip or picture for every line and builds the edit.</small>
            </button>
            <button type="button" role="radio" aria-checked={newFrom === "footage"} className={`start-option${newFrom === "footage" ? " on" : ""}`} onClick={() => setNewFrom("footage")}>
              <b>Start from my footage</b>
              <small>You already have videos. The AI watches them and writes a narrated story for the people on screen.</small>
            </button>
          </div>
          <div className="button-row">
            <button className="button primary">Create {noun.one}</button>
            <button type="button" className="button secondary" onClick={() => setCreating(false)}>Cancel</button>
          </div>
        </form>
      </Modal>
    );
  }

  if (!cut) {
    const sorted = [...project.storyCuts].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return (
      <div className="content productions">
        <div className="section-head">
          <div>
            <span className="eyebrow">{noun.many.toUpperCase()}</span>
            <h3>Productions</h3>
            <p>Every {noun.one} is made in order: script, plan, voice, visuals, sound, edit, review and publish. Open one to continue where you left off.</p>
          </div>
          <button className="button primary" onClick={() => setCreating(true)}>+ New {noun.one}</button>
        </div>
        {toolsNote}
        {sorted.length === 0
          ? <EmptyState>
              <p>No {noun.many} yet. Start with your script: Wonderboy plans the edit, records the voice, finds the clips and builds the edit.</p>
              <button className="button primary" onClick={() => setCreating(true)}>+ New {noun.one}</button>
            </EmptyState>
          : <div className="production-grid">{sorted.map(renderProductionCard)}</div>}
        {creating && renderCreate()}
      </div>
    );
  }

  const scriptMode = cut.mode === "script";
  const stockMode = cut.mode === "stock";
  const lineMode = scriptMode || stockMode;
  const used = cut.segments.filter(s => !s.skip);
  const withClip = linesWithClip(cut);
  const narrationWords = lineMode
    ? withClip.reduce((n, l) => n + countWords(l.text), 0)
    : used.reduce((n, s) => n + countWords(s.narration), 0);
  const estVideo = lineMode
    ? withClip.reduce((n, l) => {
      const w = countWords(l.text);
      const s = cut.segments.find(x => x.id === l.sceneId)!;
      return n + (w ? Math.max(2, w / (2.4 * cut.voice.speed) + 0.5) : segmentLength(s));
    }, 0)
    : used.reduce((n, s) => {
      const w = countWords(s.narration);
      return n + Math.max(segmentLength(s), w ? w / (2.4 * cut.voice.speed) + 0.5 : 0);
    }, 0);
  const renderable = lineMode ? withClip.length : used.length;
  const estVoice = narrationWords / (2.4 * cut.voice.speed);
  const voiceProvider = audioProviders.find(p => p.id === cut.voice.providerId) ?? audioProviders[0];
  const voiceCaps = voiceProvider?.caps;
  const described = cut.segments.filter(s => s.description.trim()).length;
  const outputs = cut.outputAssetIds.map(id => assetById(project, id)).filter(a => !!a).reverse();
  const addable = videoAssets.filter(a => !cut.sources.some(s => s.assetId === a.id));
  const style = styleById(cut.style);
  const autoJob = cutJobs.find(j => j.kind === "auto");
  const stockJob = cutJobs.find(j => j.kind === "stock");
  const kdenliveJob = cutJobs.find(j => j.kind === "kdenlive");
  const runningCount = cutJobs.filter(j => j.status === "running").length;
  const states = stepStates(project, cut, wasEdited(cut));
  const stepIndex = Math.max(0, PRODUCTION_STEPS.findIndex(s => s.id === step));
  const stepInfo = PRODUCTION_STEPS[stepIndex];
  const prevStep = PRODUCTION_STEPS[stepIndex - 1];
  const nextStep = PRODUCTION_STEPS[stepIndex + 1];

  /* -- shared pieces ------------------------------------------------------ */

  const sourceList = (
    <>
      <div className="stack">
        {cut.sources.map((src, i) => (
          <div key={src.assetId} className="source-row">
            <span className="source-name" title={assetById(project, src.assetId)?.name}>{i + 1}. {assetById(project, src.assetId)?.name ?? "Missing file"}</span>
            <label>FROM<input className="field" placeholder="start" defaultValue={src.start !== null ? formatTime(src.start) : ""}
              onBlur={e => editCut(c => { const x = c.sources.find(y => y.assetId === src.assetId); if (x) x.start = parseTime(e.target.value); }, "Edited story cut footage")} /></label>
            <label>TO<input className="field" placeholder="end" defaultValue={src.end !== null ? formatTime(src.end) : ""}
              onBlur={e => editCut(c => { const x = c.sources.find(y => y.assetId === src.assetId); if (x) x.end = parseTime(e.target.value); }, "Edited story cut footage")} /></label>
            <button className="tiny-button" onClick={() => editCut(c => { c.sources = c.sources.filter(x => x.assetId !== src.assetId); }, "Removed footage from a story cut")}>Remove</button>
          </div>
        ))}
      </div>
      <div className="button-row">
        <Dropdown ariaLabel="Add a video" value={addId} onChange={v => setAddId(v)}
          options={[{ value: "", label: addable.length ? "Choose a video from this project…" : "No other videos in this project" }, ...addable.map(a => ({ value: a.id, label: a.name }))]} />
        <button className="button secondary" disabled={!addId} onClick={() => { editCut(c => { c.sources.push({ assetId: addId, start: null, end: null }); }, "Added footage to a story cut"); setAddId(""); }}>Add</button>
        <UploadButton label="Upload videos" accept="video/*" onFiles={files => ws.uploadFiles(files, (d, assets) => {
          const c = d.storyCuts.find(x => x.id === cut.id);
          if (c) for (const a of assets) if (a.kind === "video") c.sources.push({ assetId: a.id, start: null, end: null });
        }, "Uploaded footage for a story cut")} />
        <LibraryPickButton onPick={ids => ws.importFromLibrary(ids, (d, assets) => {
          const c = d.storyCuts.find(x => x.id === cut.id);
          if (c) for (const a of assets) if (a.kind === "video" && !c.sources.some(x => x.assetId === a.id)) c.sources.push({ assetId: a.id, start: null, end: null });
        }, "Added footage from the Footage library to a production")} />
      </div>
    </>
  );

  const outputList = outputs.length > 0 && (
    <div className="stack story-outputs">
      {outputs.map(a => (
        <div key={a!.id} className="story-output">
          <video src={fileUrl(project.id, a!.id)} controls preload="metadata" />
          <span className="row-actions">
            <small className="muted">{a!.name}</small>
            <a className="tiny-button" href={fileUrl(project.id, a!.id)} download={a!.name}>Download MP4</a>
          </span>
        </div>
      ))}
    </div>
  );

  /* -- steps ------------------------------------------------------------- */

  /** Applies (or undoes) a suggestion from the Ask AI panel. */
  function applyAsk(field: AskField, value: string) {
    if (field === "logline") ws.mutate(d => { d.logline = value; }, "Applied the AI's project description");
    else if (field === "style") ws.mutate(d => { d.style = value; }, "Applied the AI's style brief");
    else editCut(c => { c[field] = value; }, field === "script" ? "Applied the AI's script" : field === "title" ? "Applied the AI's title" : "Applied the AI's edit direction");
  }

  const renderBriefStep = () => (
    <div className="stack">
      <p className="muted small">What every {noun.one} of <b>{project.name}</b> shares. Written once for the whole project: the AI reads it in every step (and Ask AI can write it for you).</p>
      <label>ONE-LINE DESCRIPTION
        <input className="field" maxLength={500} value={project.logline} placeholder="e.g. Sarcastic, warm comedy videos about the everyday glitches of an anxious brain"
          onChange={e => ws.mutate(d => { d.logline = e.target.value; }, "Edited the project description")} />
      </label>
      <label>STYLE BRIEF
        <textarea className="field plan-box" rows={14} maxLength={4000} value={project.style}
          placeholder={"LOOK: warm vintage film colours, soft grain…\nTONE: cinematic comedy, sarcastic but kind…\nMUSIC: playful lo-fi for jokes, calm piano for the ending…\nTEXT: short punchy words that pop in…\nCHARACTERS: an animated brain detective who appears in every video…"}
          onChange={e => ws.mutate(d => { d.style = e.target.value; }, "Edited the style brief")} />
      </label>
      <small className="muted">{project.style.length.toLocaleString()} / 4,000 characters · also used in image prompts. Recurring characters with pictures live in <button className="text-button" onClick={() => go("Characters")}>Characters ↗</button></small>
    </div>
  );

  const renderScriptStep = () => (
    <div className="stack">
      <textarea className="field script-box" aria-label="Your script" value={cut.script} placeholder="Paste or write the narration your voiceover will read, word for word…"
        onChange={e => editCut(c => { c.script = e.target.value; }, "Edited a production script")} />
      <small className="muted">{countWords(cut.script)} words · about {formatTime(countWords(cut.script) / (2.4 * cut.voice.speed))} of narration at {cut.voice.speed.toFixed(2)}× speed</small>
      {stockMode && <p className="muted small">Optional: put the clips or pictures you want in brackets, e.g. <code>(Clips: man spills coffee on shirt, bus driving away)</code> or <code>(Images: empty wallet)</code>. Movie and TV references are turned into similar generic shots, because stock sites don&apos;t have them.</p>}
      {cut.lines.length > 0 && <p className="muted small">Your script is already split into {cut.lines.length} lines (in Visuals). Changes here are used the next time you find clips; edit single lines in Visuals.</p>}
      {!askOpen && <div className="button-row"><button className="button secondary" onClick={() => toggleAsk(true)}>✳ Ask AI for ideas or a draft</button></div>}
    </div>
  );

  const renderPlanStep = () => (
    <div className="stack">
      <p className="muted small">The AI editor follows this direction when it builds the edit: the look and transitions, music for each part, sound effects on exact phrases, and on-screen text. Quote phrases from your script to place a cue exactly. Saved with this {noun.one}.</p>
      <label>EDIT DIRECTION
        <textarea className="field plan-box" rows={18} maxLength={12000} value={cut.editPrompt} onChange={e => editCut(c => { c.editPrompt = e.target.value; }, "Edited the edit direction")}
          placeholder={"Example:\nMUSIC: playful beat at -26 dB, then calm music for the ending.\nSFX: soft clock tick during “thirty seconds of overthinking”; record scratch after “You too.”\nTEXT: show “30 SECONDS OF OVERTHINKING” on that phrase."} />
      </label>
      <div className="button-row">
        <button className="tiny-button" disabled={cut.editPrompt === DEFAULT_EDIT_PROMPT}
          onClick={() => { if (!cut.editPrompt.trim() || confirm("Replace your edit direction with the default one?")) editCut(c => { c.editPrompt = DEFAULT_EDIT_PROMPT; }, "Reset the edit direction"); }}>Reset to the default direction</button>
        <small className="muted">{cut.editPrompt.length.toLocaleString()} / 12,000 characters</small>
      </div>
      {!askOpen && <div className="button-row"><button className="button secondary" onClick={() => toggleAsk(true)}>✳ Ask AI to write or improve the direction</button></div>}
    </div>
  );

  const renderOwnVoiceover = () => {
    const vo = cut.voiceoverId ? assetById(project, cut.voiceoverId) : undefined;
    const spoken = cut.lines.filter(l => l.text.trim());
    const matched = spoken.filter(l => l.voiceRange);
    const upload = (
      <UploadButton label={vo ? "Upload another recording" : "Upload my voiceover"} accept="audio/*,video/*" multiple={false} className={vo ? "button secondary" : "button primary"}
        onFiles={async files => {
          const assets = await ws.uploadFiles(files.slice(0, 1), (d, added) => {
            const a = d.assets.find(x => x.id === added[0]?.id);
            if (a && !a.tags.includes("voiceover")) a.tags.push("voiceover");
            const c = d.storyCuts.find(x => x.id === cut.id);
            if (c && a) { c.voiceoverId = a.id; for (const l of c.lines) delete l.voiceRange; c.updatedAt = nowIso(); }
          }, "Uploaded a voiceover");
          setVoCheck([]);
          if (assets[0]) await matchVoiceover(assets[0].id);
        }} />
    );
    return (
      <div className="stack vo-panel">
        <h3>Your own voiceover</h3>
        {!vo ? (
          <>
            <p className="muted small">Recorded the narration yourself? Upload it as one file (MP3, WAV, M4A… or a video&apos;s sound, up to 200 MB). Read the script in order: Wonderboy listens to your recording on this computer (free, a few minutes the first time), finds where each line&apos;s words are and uses your recording instead of the generated voice. A short pause between lines gives the cleanest cuts. Each clip then follows your timing.</p>
            <div className="button-row">{upload}</div>
          </>
        ) : (
          <>
            <p className="small">Using <b>{vo.name}</b>. {spoken.length === 0
              ? "It is matched to your lines once the script is split into lines (Visuals); building the edit also matches it automatically."
              : matched.length === spoken.length ? `All ${spoken.length} lines matched.` : matched.length ? `${matched.length} of ${spoken.length} lines matched: press “Match to lines” before building the edit.` : `Not matched to the ${spoken.length} lines yet (building the edit matches it automatically).`}</p>
            <div className="button-row">
              <button className="button secondary" disabled={!!busy || !spoken.length} onClick={() => {
                if (!matched.length || confirm("Match the voiceover to the lines again? Cuts you moved by hand are replaced.")) void matchVoiceover(vo.id);
              }}>{busy === "voiceover" ? "Listening and matching… (a few minutes the first time)" : "Match to lines"}</button>
              {upload}
              <button className="tiny-button" onClick={() => {
                if (confirm("Stop using your recording and generate the voice instead? The file stays in Assets.")) editCut(c => { delete c.voiceoverId; for (const l of c.lines) delete l.voiceRange; }, "Switched back to the generated voice");
              }}>Use a generated voice instead</button>
            </div>
            {matched.length > 0 && (
              <details className="vo-lines" open={voCheck.length > 0}>
                <summary>Check each line ({matched.length}){voCheck.length ? ` · ${voCheck.length} to check` : ""}</summary>
                <small className="muted">▶ plays that line&apos;s part of your recording. If a line starts too early or too late, move its cut: the line before it changes with it.</small>
                {spoken.map((l, i) => l.voiceRange && (
                  <div key={l.id} className={`vo-row${voCheck.includes(l.id) ? " vo-check" : ""}`}>
                    <button className="tiny-button" aria-label={`Play line ${i + 1}`} onClick={() => playVoiceRange(vo.id, l.voiceRange!.start, l.voiceRange!.end)}>▶</button>
                    <span className="vo-num">{i + 1}</span>
                    <span className="vo-text" title={l.text}>{voCheck.includes(l.id) && <span className="chip">check</span>} {l.text}</span>
                    <span className="vo-time">{tenths(l.voiceRange.start)}–{tenths(l.voiceRange.end)}</span>
                    {i > 0 && spoken[i - 1].voiceRange ? (
                      <span className="row-actions">
                        <button className="tiny-button" title="Start this line 0.25 s earlier" onClick={() => nudgeVoiceCut(l.id, -0.25)}>◀ cut</button>
                        <button className="tiny-button" title="Start this line 0.25 s later" onClick={() => nudgeVoiceCut(l.id, 0.25)}>cut ▶</button>
                      </span>
                    ) : <span />}
                  </div>
                ))}
              </details>
            )}
          </>
        )}
      </div>
    );
  };

  const renderVoiceStep = () => (
    <div className="stack">
      {lineMode && renderOwnVoiceover()}
      {lineMode && cut.voiceoverId && <p className="muted small">The settings below are not used while your own voiceover is on.</p>}
      <div className={`form-grid three${lineMode && cut.voiceoverId ? " vo-off" : ""}`}>
        <label>VOICE ENGINE
          <Dropdown value={voiceProvider?.id ?? ""} onChange={v => {
            const p = audioProviders.find(x => x.id === v);
            editCut(c => { c.voice = { providerId: v, voice: p?.caps.voices[0]?.id ?? "", speed: p?.caps.speed?.default ?? 1 }; }, "Changed the narration voice");
          }} options={audioProviders.map(p => ({ value: p.id, label: `${p.label}${p.configured ? "" : " (not configured)"}` }))} />
        </label>
        <label>VOICE
          <Dropdown value={cut.voice.voice} onChange={val => editCut(c => { c.voice.voice = val; }, "Changed the narration voice")}
            options={(voiceCaps?.voices ?? []).map(v => ({ value: v.id, label: v.label }))} />
        </label>
        <div className="voice-preview-cell"><VoicePreview providerId={voiceProvider?.id ?? ""} voice={cut.voice.voice} cloud={voiceProvider?.id !== "kokoro"} /></div>
        {voiceCaps?.speed && (
          <label>SPEED {cut.voice.speed.toFixed(2)}×
            <input className="range" type="range" min={voiceCaps.speed.min} max={voiceCaps.speed.max} step={0.05} value={cut.voice.speed}
              onChange={e => editCut(c => { c.voice.speed = Number(e.target.value); }, "Changed the narration voice")} />
          </label>
        )}
      </div>
      <p className="muted small">
        {narrationWords || countWords(cut.script)} words · about {formatTime(estVoice || countWords(cut.script) / (2.4 * cut.voice.speed))} of narration.
        {lineMode && cut.voiceoverId ? "" : <>The narration is recorded when you build the edit (about {Math.max(1, Math.round((estVoice || countWords(cut.script) / (2.4 * cut.voice.speed)) * 3 / 60))} min on this laptop with Kokoro); unchanged lines are reused. Changing the voice or speed records every line again.</>}
      </p>
    </div>
  );

  const renderStockSearch = () => (
    <>
      <p className="muted small">Find clips gives each line a clip from {tools?.stock ?? "Pixabay"} (free for monetized videos) and adds your own files in Assets that match it as alternatives. “Check clips” then looks at all of them and keeps the best, preferring your own file when it fits as well. Lines with nothing good can get an AI picture below.</p>
      {tools && !tools.stock && <p className="warn-text">Needs a free Pixabay API key: sign up at pixabay.com, copy your key from pixabay.com/api/docs, add <code>PIXABAY_API_KEY=…</code> to .env.local, then close the Wonderboy window and start it again.</p>}
      {!ai.providers?.activeLlm && ai.providers && <p className="muted small">No AI key set: lines and searches come straight from your bracket notes. With GEMINI_API_KEY the AI splits the script and writes better searches.</p>}
      <div className="find-clips">
        <button className="button primary big" disabled={!cut.script.trim() || !!busy || running.has("stock") || (cut.onlineSource !== "youtube" && !!tools && !tools.stock)} onClick={findStock}>
          {running.has("stock") ? "Finding clips…" : cut.lines.length ? "Find clips again" : "Find clips for my script"}
        </button>
        {cut.lines.length > 0 && !running.has("stock") && <small className="muted">If the script is unchanged, Find clips again keeps every line and its clip, fills in lines that have none, and adds your matching files from Assets as alternatives for “Check clips”. If you changed the script, it is split again and every line gets a new clip. To fix only some lines, open them in the storyboard instead.</small>}
        {renderLive(stockJob)}
        {!running.has("stock") && <small className="muted">Clips are 5–30 MB each. A 2–3 minute script takes a few minutes.</small>}
      </div>
      <details className="advanced" open={cut.onlineSource !== "pixabay"}>
        <summary>Other sources (risky for monetized videos)</summary>
        <div className="chip-select" role="radiogroup" aria-label="Where to look">
          {([["pixabay", `${tools?.stock ?? "Pixabay"} only (recommended)`], ["mixed", "Pixabay first, then YouTube"], ["youtube", "YouTube only"]] as const).map(([v, label]) => (
            <button key={v} type="button" className={`chip${cut.onlineSource === v ? " on" : ""}`} aria-pressed={cut.onlineSource === v}
              onClick={() => editCut(c => { c.onlineSource = v; }, "Changed where a production looks for clips")}>{label}</button>
          ))}
          {cut.onlineSource !== "pixabay" && <label className="check inline"><input type="checkbox" checked={ytCcOnly} onChange={e => setYtCcOnly(e.target.checked)} /><span>YouTube: Creative Commons only</span></label>}
        </div>
        <p className="muted small">{cut.onlineSource === "mixed"
          ? "Every line gets a Pixabay clip; the AI then checks them and lines it rates poor get a few seconds from YouTube instead."
          : cut.onlineSource === "youtube"
            ? "Every line gets a few seconds from YouTube: the AI looks at each video's thumbnails and picks the moment."
            : "YouTube clips stay their owners' property: on a monetized channel they can bring Content ID claims or a reused-content review."}</p>
      </details>
      <p className="muted small">
        {tools?.stock ?? "Pixabay"} licence: free for commercial use. Don&apos;t show recognisable people in an offensive or misleading way, or imply they endorse something.{" "}
        {tools?.stock === "Pexels"
          ? <a href="https://www.pexels.com" target="_blank" rel="noreferrer">Videos provided by Pexels</a>
          : <a href="https://pixabay.com" target="_blank" rel="noreferrer">Videos and photos from Pixabay</a>}.
      </p>
    </>
  );

  const renderOwnFootage = () => (
    <>
      <details className="cast-details" open={cut.cast.length > 0}>
        <summary>Cast (optional: the AI suggests it when it analyzes your footage)</summary>
        <span className="field-label">CAST <small className="muted">character = how they look in the footage</small></span>
        <div className="stack">
          {cut.cast.map((m, i) => (
            <div key={i} className="cast-row">
              <input className="field" aria-label="Character name" value={m.name} placeholder="Name in your script"
                onChange={e => editCut(c => { c.cast[i].name = e.target.value; }, "Edited the cast")} />
              <input className="field" aria-label="Look in the footage" value={m.look} placeholder="e.g. old man in a grey coat"
                onChange={e => editCut(c => { c.cast[i].look = e.target.value; }, "Edited the cast")} />
              <button className="tiny-button" onClick={() => editCut(c => { c.cast.splice(i, 1); }, "Edited the cast")}>Remove</button>
            </div>
          ))}
        </div>
        <div className="button-row">
          {described > 0 && <button className="button secondary" disabled={!!busy || !cut.script.trim()} onClick={() => void suggestCast()}>{busy === "cast" ? "Casting…" : "Suggest cast again"}</button>}
          <button className="tiny-button" onClick={() => editCut(c => { c.cast.push({ name: "", look: "" }); }, "Edited the cast")}>+ Add character</button>
        </div>
      </details>
      <p className="muted small">Use footage you&apos;re allowed to monetize: your own videos, free stock clips or public-domain films. Clips from copyrighted movies are usually claimed by YouTube&apos;s Content ID.</p>
      <details className="advanced" open={cutJobs.some(j => j.kind === "footage-search" && j.status === "running")}>
        <summary>Search YouTube and the Internet Archive for whole videos (optional)</summary>
        <p className="muted small">Not needed for most videos: you can download a video yourself and upload it here or in Footage.</p>
        <FootageFinder cut={cut} dl={downloads} job={cutJobs.find(j => j.kind === "footage-search")} onFind={options => start("footage-search", options)} onCancel={cancelJob} />
      </details>
      <span className="field-label">VIDEOS IN THIS {noun.one.toUpperCase()}</span>
      {cut.sources.length === 0 && <p className="small">Upload your own videos or add some from Footage. One long film or several clips both work.</p>}
      {sourceList}
      {!ai.providers?.activeLlm && ai.providers && <p className="warn-text">Finding clips needs the AI: add GEMINI_API_KEY to .env.local (free at aistudio.google.com), then close the Wonderboy window and start it again.</p>}
      {cut.sources.length > 1 && <label className="check">
        <input type="checkbox" checked={cut.mix} onChange={e => editCut(c => { c.mix = e.target.checked; }, e.target.checked ? "Mix clips from all videos" : "Use the best match from any video")} />
        <span>Mix clips from all my videos <small className="muted">(spread evenly; turn off to keep the best match and the same faces)</small></span>
      </label>}
      <div className="find-clips">
        <button className="button primary big" disabled={!cut.sources.length || !cut.script.trim() || !!busy || running.has("auto") || running.has("detect") || running.has("describe") || tools?.ok === false} onClick={findClips}>
          {running.has("auto") ? "Analyzing footage…" : cut.lines.length ? "Analyze footage again" : "Analyze footage & match script"}
        </button>
        {cut.lines.length > 0 && !running.has("auto") && <small className="warn-text">⚠ Analyzing again matches every line again: the clips you picked, uploaded or got from stock are replaced by new picks from your footage.</small>}
        {renderLive(autoJob)}
        {!running.has("auto") && <small className="muted">The AI scans your videos, watches every scene, picks a clip for each line, then looks closely at each pick and starts it at the right moment. A 15-minute stretch of film takes about 5–15 minutes on this laptop.</small>}
      </div>
      <details className="advanced">
        <summary>Advanced</summary>
        <div className="button-row">
          <Dropdown ariaLabel="Scene sensitivity" value={String(sensitivity)} onChange={v => setSensitivity(Number(v))}
            options={SENSITIVITY.map(x => ({ value: String(x.value), label: x.label }))} />
          {cut.segments.length > 0 && <label className="check inline"><input type="checkbox" checked={rescan} onChange={e => setRescan(e.target.checked)} /><span>Scan the footage again (after changing FROM/TO)</span></label>}
        </div>
        {cut.segments.length > 0 && <>
          <p className="muted small">{cut.segments.length} scenes found · {described} watched. If the AI stopped early, these buttons finish single steps:</p>
          <div className="button-row">
            <button className="button primary" disabled={!!busy || running.has("describe")} onClick={() => void start("describe", { overwrite: overwriteDescriptions })}>
              {running.has("describe") ? "Describing…" : "Describe scenes with AI"}
            </button>
            <label className="check inline"><input type="checkbox" checked={overwriteDescriptions} onChange={e => setOverwriteDescriptions(e.target.checked)} /><span>Redo existing descriptions</span></label>
          </div>
          {renderLive(cutJobs.find(j => j.kind === "describe"))}
          <div className="button-row">
            <button className="button secondary" disabled={!!busy || !cut.script.trim() || !described} onClick={() => void matchScript()}>{busy === "match" ? "Matching…" : "Only re-match clips (keep scenes and cast)"}</button>
          </div>
        </>}
      </details>
    </>
  );

  /** Picture for a line's tile: the frame where its clip starts (cached on the server), else the scene's keyframe. */
  function tileImage(l: StoryCutLine): string | null {
    const seg = cut?.segments.find(x => x.id === l.sceneId);
    if (!seg) return null;
    const asset = assetById(project, seg.assetId);
    if (asset?.kind === "video" && !stockMode) return stillUrl(project.id, seg.assetId, seg.start + l.offset);
    return seg.frames[0] ? frameUrl(project.id, seg.frames[0]) : asset?.kind === "video" ? stillUrl(project.id, seg.assetId, seg.start + l.offset) : asset?.kind === "image" ? fileUrl(project.id, seg.assetId) : null;
  }

  /** What a take is (picture or video) and where it came from, for labels. */
  function takeInfo(seg: StoryCutSegment | undefined) {
    const a = seg ? assetById(project, seg.assetId) : undefined;
    const t = a?.tags ?? [];
    const model = t.find(x => x.startsWith("cloudflare-flux-2-klein")) ? "FLUX.2 klein" : t.includes("cloudflare-flux-1-schnell") ? "FLUX.1 schnell" : "";
    const source = t.includes("ai-image") ? `AI picture${model ? ` · ${model}` : ""}`
      : t.includes("own-clip") ? "Your clip"
      : t.includes("pixabay") ? "Pixabay" : t.includes("pexels") ? "Pexels"
      : t.includes("youtube") ? "YouTube" : "Your footage";
    const date = a?.createdAt ? new Date(a.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
    return { isImage: a?.kind === "image", source, date };
  }

  /** A small picture for any take: its keyframe, the picture itself, or a frame from the video. */
  function takeThumb(seg: StoryCutSegment): string | null {
    const a = assetById(project, seg.assetId);
    if (a?.kind === "image") return fileUrl(project.id, seg.assetId);
    if (seg.frames[0]) return frameUrl(project.id, seg.frames[0]);
    return a?.kind === "video" ? stillUrl(project.id, seg.assetId, seg.start) : null;
  }

  function renderKindBadge(isImage: boolean) {
    return <span className={`kind-badge ${isImage ? "pic" : "vid"}`}>{isImage ? "PICTURE" : "VIDEO"}</span>;
  }

  /** Pager pinned to the bottom of the line window: ← Prev · 1 … 25 26 [27] 28 29 … 30 · Next →, the same size for 10 or 1,000 lines. */
  function renderLinePager(index: number, c: StoryCut, moveTo: (i: number) => void) {
    const n = c.lines.length;
    const keep = [...new Set([0, n - 1, ...[-2, -1, 0, 1, 2].map(d => index + d)])].filter(k => k >= 0 && k < n).sort((x, y) => x - y);
    const items: (number | "gap")[] = [];
    keep.forEach((k, at) => { if (at && k - keep[at - 1] > 1) items.push("gap"); items.push(k); });
    return (
      <nav className="line-pager" aria-label="Lines">
        <button type="button" className="button secondary" disabled={index <= 0} onClick={() => moveTo(index - 1)}>← Prev</button>
        <div className="line-pager-pages">
          {items.map((k, at) => {
            if (k === "gap") return <span key={`gap-${at}`} className="line-page-gap" aria-hidden="true">…</span>;
            const s = c.segments.find(y => y.id === c.lines[k].sceneId);
            const pic = s ? assetById(project, s.assetId)?.kind === "image" : false;
            return (
              <button key={k} type="button" className={`line-page${k === index ? " on" : ""}${!s ? " empty" : pic ? " pic" : " vid"}`}
                aria-current={k === index ? "page" : undefined} title={`Line ${k + 1} · ${!s ? "no clip" : pic ? "picture" : "video"}`}
                onClick={() => moveTo(k)}>{k + 1}</button>
            );
          })}
        </div>
        <button type="button" className="button primary" disabled={index >= n - 1} onClick={() => moveTo(index + 1)}>Next →</button>
      </nav>
    );
  }

  function renderFullView() {
    if (!fullView) return null;
    const info = takeInfo(fullView);
    const url = fileUrl(project.id, fullView.assetId);
    return (
      <Modal title={`${info.isImage ? "Picture" : "Video"} · ${info.source}${info.date ? ` · ${info.date}` : ""}`} wide onClose={() => setFullView(null)}>
        {info.isImage
          // eslint-disable-next-line @next/next/no-img-element
          ? <img className="full-view" src={url} alt="" />
          : <video className="full-view" src={`${url}#t=${fullView.start.toFixed(2)},${fullView.end.toFixed(2)}`} controls autoPlay />}
        <div className="modal-actions row-actions"><button className="button secondary" onClick={() => setFullView(null)}>Close</button></div>
      </Modal>
    );
  }

  const isWeak = (l: StoryCutLine) => l.fit === "poor" || l.fit === "loose";
  const hasClip = (l: StoryCutLine) => !!cut?.segments.some(x => x.id === l.sceneId);

  /** All lines as a compact grid of tiles; a tile opens the full line editor in a window. */
  const renderStoryboard = () => {
    if (!cut) return null;
    const weak = cut.lines.filter(isWeak).length;
    const none = cut.lines.filter(l => !hasClip(l)).length;
    const shown = cut.lines.map((l, i) => ({ l, i })).filter(({ l }) => lineFilter === "all" || (lineFilter === "weak" ? isWeak(l) : !hasClip(l)));
    const openIndex = cut.lines.findIndex(l => l.id === openLineId);
    const openLine = openIndex >= 0 ? cut.lines[openIndex] : null;
    const closeLine = () => { setOpenLineId(null); setPreviewId(null); };
    const moveTo = (index: number) => { setPreviewId(null); setOpenLineId(cut.lines[index]?.id ?? null); };
    const sceneNo = new Map(cut.visualScenes.flatMap((s, k) => s.lineIds.map(id => [id, k + 1] as const)));
    return <>
      <div className="storyboard-bar">
        <div className="chip-select" role="radiogroup" aria-label="Show lines">
          {([["all", `All ${cut.lines.length}`], ["weak", `Weak fit ${weak}`], ["none", `No clip ${none}`]] as const).map(([v, label]) => (
            <button key={v} type="button" className={`chip${lineFilter === v ? " on" : ""}`} aria-pressed={lineFilter === v} onClick={() => setLineFilter(v)}>{label}</button>
          ))}
        </div>
        <small className="muted">Click a line to play its clip, swap it, or edit the text.</small>
      </div>
      {shown.length === 0 && <p className="muted small">No lines here.</p>}
      <div className="storyboard">
        {shown.map(({ l, i }) => {
          const img = tileImage(l);
          return (
            <button key={l.id} type="button" className={`line-tile${l.fit ? ` fit-${l.fit}` : ""}${hasClip(l) ? "" : " empty"}`} onClick={() => setOpenLineId(l.id)}>
              <span className="line-tile-img">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {img ? <img src={img} alt="" loading="lazy" /> : <span className="muted">No clip yet</span>}
                <span className="line-tile-num">{i + 1}</span>
                {hasClip(l) && (() => {
                  const t = takeInfo(cut.segments.find(x => x.id === l.sceneId));
                  return <span className="line-tile-scene" title={`${sceneNo.has(l.id) ? `Scene ${sceneNo.get(l.id)} · ` : ""}${t.isImage ? "Picture" : "Video"} · ${t.source}`}>{sceneNo.has(l.id) ? `S${sceneNo.get(l.id)} · ` : ""}{t.isImage ? "picture" : "video"}</span>;
                })()}
                {l.fit && <span className={`fit-badge ${l.fit}`}>{FIT_LABEL[l.fit]}</span>}
              </span>
              <span className="line-tile-text">{l.text || <i className="muted">Empty line</i>}</span>
            </button>
          );
        })}
      </div>
      {openLine && (
        <Modal title={`Line ${openIndex + 1} of ${cut.lines.length}`} wide onClose={closeLine}>
          {renderPlannedShot(openLine)}
          {stockMode ? renderStockLine(openLine, openIndex, cut) : renderLine(openLine, openIndex, cut)}
          {renderOwnClipRow(openLine)}
          {renderLinePager(openIndex, cut, moveTo)}
        </Modal>
      )}
      {renderFullView()}
      {renderAssetPick()}
    </>;
  };

  const renderVisualsStep = () => (
    <div className="stack">
      <span className="field-label">WHERE DO THE CLIPS COME FROM?</span>
      <div className="chip-select" role="radiogroup" aria-label="Where the clips come from">
        <button type="button" className={`chip${stockMode ? " on" : ""}`} aria-pressed={stockMode} onClick={() => editCut(c => { c.mode = "stock"; }, "Switched a production to free stock clips")}>Free stock clips ({tools?.stock ?? "Pixabay"})</button>
        <button type="button" className={`chip${scriptMode ? " on" : ""}`} aria-pressed={scriptMode} onClick={() => editCut(c => { c.mode = "script"; }, "Switched a production to my own footage")}>My own footage (uploaded)</button>
      </div>
      <small className="muted">{stockMode
        ? "Each line gets a free stock clip (safe for monetized videos), and your own videos and pictures in Assets that match it; “Check clips” keeps the best, yours first when it fits as well. Lines with no good clip can get an AI picture."
        : "The AI picks a scene for every line from videos you upload or add from Footage. Lines with a weak scene can get a free stock clip or an AI picture."}</small>
      {cut.lines.length > 0
        ? <details className="setup-fold">
            <summary>{stockMode
              ? `Find clips again, or change where clips come from`
              : `Footage: ${cut.sources.length} video${cut.sources.length === 1 ? "" : "s"} · ${cut.segments.length} scenes · analyze again`}</summary>
            {stockMode ? renderStockSearch() : renderOwnFootage()}
          </details>
        : stockMode ? renderStockSearch() : renderOwnFootage()}

      {(cut.lines.length > 0 || (scriptMode && cut.segments.length > 0)) && <>
        <h4 className="sub-title">Clips for your lines <small className="muted">{cut.lines.length} lines · {withClip.length} with a clip · about {formatTime(estVideo)} of video</small></h4>
        {renderScenePlan()}
        {renderWeakLineTools()}
        {cut.lines.length > 0 && renderStoryboard()}
        {scriptMode && cut.segments.length > 0 && <details className="scene-library">
          <summary>AI-detected scene library ({cut.segments.length} scenes): review and fix descriptions</summary>
          <div className="scene-cut-list">{cut.segments.map((s, i) => renderSegment(s, i, cut, true))}</div>
        </details>}
        {renderScenePicker(cut)}
      </>}
    </div>
  );

  const renderSoundStep = () => (
    <div className="stack">
      <p className="muted small">The AI editor picks music and sound effects from this project&apos;s audio files to match your edit direction in Plan. Import music and effects you&apos;re allowed to use (for example from YouTube&apos;s Audio Library); Wonderboy doesn&apos;t download them.</p>
      <div className="button-row">
        <Dropdown ariaLabel="Audio files AI can match" value={kdenliveMusicChoice} onChange={setKdenliveMusicChoice}
          options={[
            { value: "auto", label: `AI picks from all project audio (${audioAssets.length})` },
            { value: "selected", label: `AI picks from chosen files (${availableMusicCandidateIds.length})` },
          ]} />
        {kdenliveMusicChoice === "selected" && <button type="button" className="button secondary" onClick={() => setPickMusicCandidates(true)}>Choose files</button>}
        <UploadButton label="Import audio" accept="audio/*" onFiles={files => ws.uploadFiles(files, undefined, "Imported audio for a production")} />
      </div>
      {audioAssets.length === 0 && <small className="muted">No audio files yet. Import your music and sound effects first; without them the edit has narration only.</small>}
      <label className="check inline">
        <input type="checkbox" checked={kdenliveAnalyzeAudio} onChange={e => setKdenliveAnalyzeAudio(e.target.checked)} />
        <span>Listen to the audio files to match them (local, free)</span>
      </label>
      <small className="muted">{kdenliveAnalyzeAudio
        ? "A local model listens to each file once (saved for next time) and matches cues by how they sound and by their file names and tags. Files of 25 s or longer count as music, shorter ones as sound effects (tag a file “music” or “sfx” to override); voices made in Wonderboy are skipped. A cue with no convincing match is left out and listed as missing, so descriptive file names help. First use downloads about 160 MB; up to 80 files."
        : "Uses file names, tags and notes only; the audio itself is not analyzed."}</small>
      <label>ORIGINAL CLIP SOUND UNDER THE VOICE {Math.round(cut.filmVolume * 100)}%
        <input className="range" type="range" min={0} max={1} step={0.05} value={cut.filmVolume}
          onChange={e => editCut(c => { c.filmVolume = Number(e.target.value); }, "Changed the clip sound level")} />
      </label>
      {pickMusicCandidates && <AssetPicker kinds={["audio"]} selected={availableMusicCandidateIds} onPick={setKdenliveMusicCandidates} onClose={() => setPickMusicCandidates(false)} title="Choose audio files for AI matching" />}
    </div>
  );

  const renderEditStep = () => (
    <div className="stack">
      {lineMode && <p className="muted small">The AI editor follows your edit direction from <button className="text-button" onClick={() => goStep("plan")}>Plan</button> and the audio from <button className="text-button" onClick={() => goStep("sound")}>Sound</button>, reviews each line&apos;s clip, then builds an editable Kdenlive project (it opens by itself when ready).</p>}
      <div className={`button-row${lineMode ? " story-kdenlive-actions" : ""}`}>
        {lineMode && <button className="button primary" disabled={!!busy || running.has("kdenlive") || running.has("check") || running.has("auto") || !renderable || tools?.ok === false || (kdenliveMusicChoice === "selected" && !availableMusicCandidateIds.length)}
          onClick={() => void start("kdenlive", { skipVoice: skipKdenliveVoice, aiEdit: true, analyzeAudio: kdenliveAnalyzeAudio, editPrompt: cut.editPrompt, musicChoice: kdenliveMusicChoice, musicCandidates: availableMusicCandidateIds, recheckClips: kdenliveRecheckClips && !kdenliveKeepClips, keepClips: kdenliveKeepClips, replan: kdenliveReplan })}>
          {running.has("kdenlive") ? "AI editing…" : "AI edit & open in Kdenlive"}
        </button>}
        <button className={`button ${lineMode ? "secondary" : "primary"}`} disabled={!!busy || running.has("render") || !renderable || tools?.ok === false} onClick={() => void start("render")}>
          {running.has("render") ? "Rendering…" : "Render MP4"}
        </button>
        <button className="button secondary" disabled={!!busy || running.has("kdenlive") || !renderable || tools?.ok === false} onClick={() => void start("kdenlive", { skipVoice: skipKdenliveVoice })}
          title={skipKdenliveVoice ? "Builds a Kdenlive project without generating narration; clip timing is estimated from the script." : "Builds the same edit as the MP4 render (no AI, no music) and opens it in Kdenlive."}>
          {running.has("kdenlive") ? "Building the Kdenlive project…" : "Plain Kdenlive project"}
        </button>
        {kdenliveJob?.status === "succeeded" && <button className="tiny-button" onClick={() => void openKdenlive(kdenliveJob.id)}>Open the last Kdenlive project again</button>}
      </div>
      {!renderable && <p className="warn-text small">{lineMode ? "No line has a clip yet: find clips in Visuals first." : "No scenes to use yet."}</p>}
      {renderLive(cutJobs.find(j => j.kind === "render"))}
      {renderLive(kdenliveJob)}
      {kdenliveJob?.status === "succeeded" && kdenliveJob.notes && <p className="muted small">Kdenlive project: {kdenliveJob.notes}</p>}
      <p className="muted small">
        Output: 1920×1080, 30 fps. About {formatTime(estVideo)} long. On this laptop the voice takes roughly {Math.max(1, Math.round(estVoice * 3 / 60))} min
        and the MP4 about {Math.max(1, Math.round(estVideo / 60))} min to render, in the background. “Render MP4” is the quick version: clips and narration only.
      </p>
      <label className="check inline">
        <input type="checkbox" checked={skipKdenliveVoice} onChange={e => setSkipKdenliveVoice(e.target.checked)} />
        <span>Kdenlive without narration <small className="muted">(clips only; timing is estimated from the script)</small></span>
      </label>
      <label className="check inline">
        <input type="checkbox" checked={kdenliveReplan} onChange={e => setKdenliveReplan(e.target.checked)} />
        <span>Plan again with AI <small className="muted">(otherwise, if the edit direction hasn&apos;t changed, the last plan is reused: no AI call, no quota)</small></span>
      </label>
      {lineMode && <>
        <label className="check inline">
          <input type="checkbox" checked={kdenliveKeepClips} onChange={e => setKdenliveKeepClips(e.target.checked)} />
          <span>Keep my clip choices <small className="muted">(no AI clip review: the AI edit only adds sound, music, transitions and motion)</small></span>
        </label>
        {!kdenliveKeepClips && <>
        <label className="check inline">
          <input type="checkbox" checked={kdenliveRecheckClips} onChange={e => setKdenliveRecheckClips(e.target.checked)} />
          <span>Review all clips again</span>
        </label>
        <small className="muted">{kdenliveRecheckClips
          ? "The AI looks at the frames of every line's clip options again, using your edit direction (slow: a few minutes per 10 lines)."
          : "Clips already checked are kept; the AI only reviews new lines and lines whose clip or text you changed (it may swap them for a better option)."}</small>
        </>}
      </>}
      {outputs.length > 0 && <>
        <span className="field-label">LATEST RENDER</span>
        <div className="stack story-outputs">
          <div className="story-output"><video src={fileUrl(project.id, outputs[0]!.id)} controls preload="metadata" /></div>
        </div>
      </>}
    </div>
  );

  const renderReviewStep = () => {
    const rated = cut.lines.filter(l => l.fit && l.text.trim());
    const count = (fit: "good" | "loose" | "poor") => rated.filter(l => l.fit === fit).length;
    return (
      <div className="stack">
        {outputList || <p className="muted small">No MP4 yet. Render one in <button className="text-button" onClick={() => goStep("edit")}>Edit</button>, or review the Kdenlive project in Kdenlive.</p>}
        {lineMode && <>
          <span className="field-label">HOW WELL THE CLIPS FIT</span>
          {rated.length
            ? <p className="small">{count("good")} good · {count("loose")} loose · {count("poor")} poor · {cut.lines.filter(l => l.text.trim()).length - rated.length} not checked yet</p>
            : <p className="muted small">No clip has been checked yet. “Check clips with AI” in Visuals (or the AI edit) rates each one.</p>}
          {rated.filter(l => l.fit !== "good").length > 0 && <ol className="review-list">
            {cut.lines.map((l, i) => l.fit && l.fit !== "good" && l.text.trim() ? (
              <li key={l.id}>
                <span className={`fit-badge ${l.fit}`}>{FIT_LABEL[l.fit]}</span> <b>Line {i + 1}:</b> “{l.text.trim()}”
                {l.fitNote && <small className="muted"> {l.fitNote}</small>}
              </li>
            ) : null)}
          </ol>}
          {rated.some(l => l.fit !== "good") && <button className="button secondary" onClick={() => goStep("visuals")}>Fix weak clips in Visuals</button>}
          <p className="muted small">Next update: a scene-by-scene review where the AI explains each choice and you ask for changes to one scene at a time.</p>
        </>}
      </div>
    );
  };

  const renderPublishStep = () => {
    const credits = lineMode ? stockCredits(cut) : "";
    const latest = outputs[0];
    return (
      <div className="stack">
        {latest
          ? <div className="button-row"><a className="button primary" href={fileUrl(project.id, latest.id)} download={latest.name}>Download the latest MP4</a><small className="muted">{latest.name}</small></div>
          : <p className="muted small">No MP4 yet: render one in <button className="text-button" onClick={() => goStep("edit")}>Edit</button>, or render from Kdenlive.</p>}
        {kdenliveJob?.status === "succeeded" && <p className="muted small">Captions for YouTube: the <code>.srt</code> file is saved next to the Kdenlive project. In YouTube Studio, open the video → Subtitles → Upload file.</p>}
        <span className="field-label">CREDITS FOR YOUR VIDEO DESCRIPTION</span>
        {credits
          ? <>
              <pre className="code-block">{credits}</pre>
              <button className="tiny-button" onClick={() => { void navigator.clipboard?.writeText(credits); notify("Credits copied."); }}>Copy credits</button>
            </>
          : <p className="muted small">No stock clips need a credit. Pixabay and Pexels don&apos;t require one, but crediting creators is appreciated.</p>}
        <p className="muted small">Next update: the AI drafts the title, description, chapters and tags.</p>
      </div>
    );
  };

  function renderStep(id: ProductionStepId) {
    switch (id) {
      case "brief": return renderBriefStep();
      case "script": return renderScriptStep();
      case "plan": return renderPlanStep();
      case "voice": return renderVoiceStep();
      case "visuals": return renderVisualsStep();
      case "sound": return renderSoundStep();
      case "edit": return renderEditStep();
      case "review": return renderReviewStep();
      case "publish": return renderPublishStep();
    }
  }

  /* -- "start from my footage": the original single-page flow --------------- */

  const renderFromFootage = () => (
    <>
      <div className="panel">
        <h3 className="step-title"><span className="step-num">1</span> Source footage</h3>
        <p className="muted small">
          Use footage you&apos;re allowed to monetize: free stock clips (Pexels, Pixabay) or public-domain films (check each film&apos;s status).
          Clips from copyrighted movies are usually claimed by YouTube&apos;s Content ID.
        </p>
        {cut.sources.length === 0 && <p className="small">Add one long film or several stock clips.</p>}
        {sourceList}
        <div className="button-row">
          <Dropdown ariaLabel="Scene sensitivity" value={String(sensitivity)} onChange={v => setSensitivity(Number(v))}
            options={SENSITIVITY.map(s => ({ value: String(s.value), label: s.label }))} />
          <button className="button primary" disabled={!cut.sources.length || !!busy || running.has("detect") || tools?.ok === false} onClick={detect}>
            {running.has("detect") ? "Finding scenes…" : cut.segments.length ? "Detect scenes again" : "Detect scenes"}
          </button>
        </div>
        {renderLive(cutJobs.find(j => j.kind === "detect"))}
        <p className="muted small">Long films take a few minutes on this laptop. Set FROM/TO (e.g. 12:30) to use only part of a film.</p>
      </div>

      {cut.segments.length > 0 && (
        <div className="panel">
          <h3 className="step-title"><span className="step-num">2</span> AI scene breakdown <small className="muted">{cut.segments.length} scenes · {described} described · {formatTime(cut.segments.reduce((n, x) => n + segmentLength(x), 0))} of footage</small></h3>
          <p className="muted small">The AI sees 1–2 still frames per scene, so it can misread an action or a feeling. Fix descriptions where needed: the story is written from them.</p>
          <div className="button-row">
            <button className="button primary" disabled={!!busy || running.has("describe")} onClick={() => void start("describe", { overwrite: overwriteDescriptions })}>
              {running.has("describe") ? "Describing…" : "Describe scenes with AI"}
            </button>
            <label className="check inline"><input type="checkbox" checked={overwriteDescriptions} onChange={e => setOverwriteDescriptions(e.target.checked)} /><span>Redo existing descriptions</span></label>
          </div>
          {renderLive(cutJobs.find(j => j.kind === "describe"))}
          <h3 className="step-title"><span className="step-num">3</span> Story</h3>
          <div className="form-grid">
            <label>STYLE
              <Dropdown value={cut.style} onChange={v => editCut(c => { c.style = v; }, "Changed story cut style")}
                options={STORY_STYLES.map(s => ({ value: s.id, label: `${s.label} — ${s.footage}` }))} />
            </label>
            <label>YOUR DIRECTION (OPTIONAL)
              <textarea className="field textarea-small" value={cut.instructions} placeholder="e.g. The old man is the narrator's father. Set in Mumbai. End with forgiveness."
                onChange={e => editCut(c => { c.instructions = e.target.value; }, "Edited story cut direction")} />
            </label>
          </div>
          {style.prompt && <p className="muted small">{style.prompt}</p>}
          <div className="button-row">
            <button className="button primary" disabled={!!busy || !described} onClick={() => void writeStory()}>{busy === "story" ? "Writing…" : "Write story with AI"}</button>
            <small className="muted">{narrationWords} words of narration · about {formatTime(estVideo)} of video</small>
          </div>
          <div className="scene-cut-list">{cut.segments.map((s, i) => renderSegment(s, i, cut))}</div>
        </div>
      )}

      {cut.segments.length > 0 && <>
        <div className="panel">
          <h3 className="step-title"><span className="step-num">4</span> Voice</h3>
          {renderVoiceStep()}
          <label>FILM SOUND UNDER THE VOICE {Math.round(cut.filmVolume * 100)}%
            <input className="range" type="range" min={0} max={1} step={0.05} value={cut.filmVolume}
              onChange={e => editCut(c => { c.filmVolume = Number(e.target.value); }, "Changed story cut film volume")} />
          </label>
        </div>
        <div className="panel">
          <h3 className="step-title"><span className="step-num">5</span> Edit</h3>
          {renderEditStep()}
          {outputs.length > 1 && <details className="advanced"><summary>All renders ({outputs.length})</summary>{outputList}</details>}
        </div>
      </>}
    </>
  );

  return (
    <div className="content productions">
      <div className="panel production-bar">
        <button className="button secondary" onClick={closeProduction}>← All {noun.many}</button>
        <input className="field production-title" aria-label="Title" value={cut.title} onChange={e => editCut(c => { c.title = e.target.value; }, `Renamed a ${noun.one}`)} />
        {toolsPill}
        <button className={`button secondary${runningCount ? " is-running" : ""}`} aria-expanded={drawer} onClick={() => setDrawer(d => !d)}>
          Activity{runningCount ? ` · ${runningCount} running` : ""}
        </button>
        <span className="more-menu">
          <button className="button secondary" aria-haspopup="menu" aria-expanded={moreOpen} aria-label={`More for this ${noun.one}`} title="More" onClick={() => setMoreOpen(o => !o)}>⋯</button>
          {moreOpen && <>
            <span className="menu-backdrop" aria-hidden="true" onClick={() => setMoreOpen(false)} />
            <span className="more-menu-list" role="menu">
              <button role="menuitem" className="text-button danger-text" onClick={() => { setMoreOpen(false); deleteProduction(cut); }}>Delete this {noun.one}…</button>
            </span>
          </>}
        </span>
      </div>
      {toolsNote}

      {lineMode ? <>
        <nav className="step-bar" aria-label="Production steps">
          {PRODUCTION_STEPS.map((s, i) => (
            <button key={s.id} type="button" title={s.hint} aria-current={s.id === step ? "step" : undefined}
              className={`step-chip ${states[s.id]}${s.id === step ? " active" : ""}`} onClick={() => goStep(s.id)}>
              <span className="step-chip-mark" aria-hidden="true">{states[s.id] === "done" ? "✓" : i === 0 ? "★" : i}</span>
              <span>{s.label}</span>
              {states[s.id] === "done" && <span className="sr-only"> (done)</span>}
            </button>
          ))}
        </nav>
        <section className="panel step-panel" aria-labelledby="production-step-title">
          <div className="step-head">
            <span className="eyebrow">{stepIndex === 0 ? "ONCE PER PROJECT" : `STEP ${stepIndex} OF ${PRODUCTION_STEPS.length - 1}`}</span>
            <h3 id="production-step-title">{stepInfo.label}</h3>
            <p className="muted">{stepInfo.hint}</p>
          </div>
          {renderStep(stepInfo.id)}
          <div className="step-footer">
            {prevStep ? <button className="button secondary" onClick={() => goStep(prevStep.id)}>← {prevStep.label}</button> : <span />}
            {nextStep && <button className="button primary" onClick={() => goStep(nextStep.id)}>Next: {nextStep.label} →</button>}
          </div>
        </section>
        {askOpen && (
          <ProductionAi projectId={project.id} cutId={cut.id} step={step} llmReady={!ai.providers || !!ai.providers.activeLlm}
            values={{ title: cut.title, script: cut.script, editPrompt: cut.editPrompt, logline: project.logline, style: project.style }}
            onApply={applyAsk} onClose={() => toggleAsk(false)} />
        )}
        {topbarSlot && createPortal(
          <button type="button" className={`button ${askOpen ? "primary" : "secondary"} topbar-ask`} aria-pressed={askOpen} onClick={() => toggleAsk(!askOpen)}>✳ Ask AI</button>,
          topbarSlot)}
      </> : renderFromFootage()}

      {drawer && <div className="drawer-backdrop" aria-hidden="true" onClick={() => setDrawer(false)} />}
      {drawer && (
        <aside className="activity-drawer" aria-label="Activity">
          <div className="panel-head">
            <h3>Activity</h3>
            <span className="row-actions">
              <button className="text-button" onClick={() => void refresh()}>Refresh</button>
              <button className="tiny-button" onClick={() => setDrawer(false)} aria-label="Close activity">✕</button>
            </span>
          </div>
          {cutJobs.length
            ? <div className="stack">{cutJobs.slice(0, 8).map(renderJob)}</div>
            : <p className="muted small">Nothing has run for this {noun.one} yet.</p>}
        </aside>
      )}
    </div>
  );
}
