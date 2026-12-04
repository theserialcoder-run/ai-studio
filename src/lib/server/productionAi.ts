// Ask AI inside a production: a step-aware creative director that answers questions and suggests new text for
// fields (title, script, edit direction, channel brief). Nothing is applied here: the creator applies each change.
// Server-only.
import { randomUUID } from "node:crypto";
import { nowIso } from "../projectModel";
import { ASK_FIELDS, PRODUCTION_STEPS, productionNoun, STEP_AI, type AskChange, type AskField, type AskMessage, type ProductionStepId } from "../production";
import { parseJsonLoose } from "../proposals";
import type { ID, Project, StoryCut } from "../types";
import { chat } from "./ai/llm";
import { readProject, readSideFile, StorageError, updateSideFile } from "./storage";

/** production-chats.json: one conversation per production (keyed by its id). */
type Store = Record<ID, AskMessage[]>;

const MAX_MESSAGES = 100;
const HISTORY_FOR_MODEL = 20;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… [truncated]` : s);
const words = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);
const isStep = (v: unknown): v is ProductionStepId => PRODUCTION_STEPS.some(s => s.id === v);

function findCut(project: Project, cutId: unknown): StoryCut {
  const cut = project.storyCuts.find(c => c.id === cutId);
  if (!cut) throw new StorageError("That production no longer exists.", 404);
  return cut;
}

/** What one line's clip is, from its segment's asset tags. */
function clipKind(project: Project, cut: StoryCut, sceneId: ID | null): string {
  const seg = cut.segments.find(s => s.id === sceneId);
  if (!seg) return "no clip yet";
  const tags = project.assets.find(a => a.id === seg.assetId)?.tags ?? [];
  const kind = tags.includes("ai-image") ? "AI picture" : tags.includes("stock") ? "stock clip" : tags.includes("online-clip") ? "YouTube clip" : "own footage";
  return `${kind}${seg.description ? `: ${clip(seg.description, 140)}` : ""}`;
}

/** Everything the model needs about the project and this production, as plain text. */
function productionContext(project: Project, cut: StoryCut, step: ProductionStepId): string {
  const noun = productionNoun(project.kind);
  const out: string[] = [];
  out.push(`PROJECT: "${project.name}" (a ${project.kind}; each production is a ${noun.one})`);
  out.push(`Description: ${project.logline || "(none yet)"}`);
  out.push(`Style brief: ${project.style.trim() ? clip(project.style, 4000) : "(none yet)"}`);
  if (project.characters.length) {
    out.push("Recurring characters:");
    for (const c of project.characters.slice(0, 12)) out.push(`- ${c.name}: ${clip([c.description, c.appearance, c.personality].filter(Boolean).join(" | "), 300)}`);
  }
  const others = project.storyCuts.filter(c => c.id !== cut.id).map(c => `"${c.title}"`);
  if (others.length) out.push(`Other ${noun.many} in this project: ${clip(others.join(", "), 1500)}`);

  const seconds = words(cut.script) / (2.4 * (cut.voice.speed || 1));
  out.push("", `THIS ${noun.one.toUpperCase()}: "${cut.title}"`);
  out.push(`Visuals come from: ${cut.mode === "stock" ? "free stock clips from the internet (Pixabay)" : cut.mode === "script" ? "the creator's own footage" : "the creator's footage, with an AI-written story"}`);
  out.push(`Voice: ${cut.voice.voice || "(none)"} (${cut.voice.providerId || "no engine"}), speed ${cut.voice.speed.toFixed(2)}×`);
  out.push(`Script: ${words(cut.script)} words, about ${Math.round(seconds)} s of narration`);
  out.push("SCRIPT (exact text):", cut.script.trim() ? clip(cut.script, 16000) : "(empty)");
  out.push("", "EDIT DIRECTION (exact text):", cut.editPrompt.trim() ? clip(cut.editPrompt, 12000) : "(empty)");

  if (cut.lines.length && ["visuals", "edit", "review", "plan", "sound"].includes(step)) {
    out.push("", `LINES (${cut.lines.length}; the script split for the edit, with each line's clip and the AI check of how well it fits):`);
    cut.lines.slice(0, 120).forEach((l, i) => {
      const fit = l.fit ? ` · fit ${l.fit}${l.fitNote ? ` (${clip(l.fitNote, 160)})` : ""}` : "";
      out.push(`${i + 1}. "${clip(l.text, 200)}" → ${clipKind(project, cut, l.sceneId)}${fit}`);
    });
  }

  const audio = project.assets.filter(a => a.kind === "audio" && !a.tags.includes("generated"));
  if (["plan", "sound", "edit"].includes(step)) {
    out.push("", `AUDIO FILES IN THE PROJECT (${audio.length}; names only, you cannot hear them):`);
    out.push(audio.length ? clip(audio.map(a => `- ${a.name}${a.tags.length ? ` [${a.tags.join(", ")}]` : ""}`).join("\n"), 5000) : "(none: the creator must import music and sound effects in the Sound step)");
  }
  if (cut.outputAssetIds.length) out.push("", `Rendered videos: ${cut.outputAssetIds.length} (you cannot watch them).`);
  return out.join("\n");
}

function systemPrompt(project: Project, cut: StoryCut, step: ProductionStepId): string {
  const noun = productionNoun(project.kind);
  const info = PRODUCTION_STEPS.find(s => s.id === step);
  const fields = STEP_AI[step].fields;
  const fieldList = fields.length
    ? fields.map(f => `- "${f}": ${ASK_FIELDS[f].about} (max ${ASK_FIELDS[f].max} characters)`).join("\n")
    : "(none on this step: answer only, and leave \"changes\" empty)";
  return `You are the creative director and film editor inside Wonderboy AI Studio, the creator's production app for the ${project.kind} "${project.name}". You help make this ${noun.one} step by step, like a small film studio: clear story, cinematic look, warm comedy where it fits.

THE WORKFLOW, one step per screen: Brief (the project's style brief) → Script (the narration, word for word) → Plan (the edit direction the AI editor follows) → Voice (who reads the narration) → Visuals (a clip or picture for every script line: free stock clips, the creator's own footage, or AI pictures) → Sound (music and sound-effect files imported into the project) → Edit (the AI builds a Kdenlive project and an MP4) → Review → Publish (YouTube).
The creator is on the ${info?.label ?? step} step now: ${info?.hint ?? ""}.

WHAT THE AI EDITOR CAN DO (only direct these): music over ranges of the video with a level in dB and crossfades; sound effects at an exact quoted phrase of the narration; short on-screen text at an exact phrase (a few words, never full sentences) or word-by-word karaoke; transitions (crossfade, cut, dip to black, wipes left/right/up/down, circle, clock); slow camera moves on clips (zoom in, zoom out, pans; subtle, medium or strong). It uses only audio files already in the project and reports missing ones. It never changes the narration or the order of the lines.

RULES
- Never rewrite the narration unless the creator asks you to, or asks for a first draft. When improving it, keep their voice, jokes and meaning, and say what you changed.
- When a cue refers to the script, quote the phrase exactly as written in the script.
- You see only text: the script, clip descriptions and AI fit ratings below. You cannot watch clips or hear audio. Say so when it matters.
- Never claim a change is made. The creator reviews your suggestion and applies it.
- Be concise and practical. Plain English. Short paragraphs or "- " lists. No markdown headings, no bold.

ANSWER WITH JSON ONLY:
{"reply": "your answer", "changes": [{"field": "...", "value": "the complete new text of the field", "why": "one short sentence"}]}
Fields you may suggest a new text for on this step:
${fieldList}
"value" replaces the whole field, so include everything that should stay. At most one change per field. Leave "changes" as [] when you are only answering, advising or giving options to choose from (for example a list of titles: put them in "reply").

${productionContext(project, cut, step)}`;
}

function cleanChanges(raw: unknown, allowed: AskField[]): AskChange[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<AskField>();
  const out: AskChange[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const field = r.field as AskField;
    if (!allowed.includes(field) || seen.has(field) || typeof r.value !== "string" || !r.value.trim()) continue;
    seen.add(field);
    out.push({ field, value: r.value.trim().slice(0, ASK_FIELDS[field].max), why: typeof r.why === "string" ? r.why.trim().slice(0, 300) : "" });
  }
  return out;
}

/** How an earlier assistant turn is replayed to the model (the suggested texts are long; the field names are enough). */
const replay = (m: AskMessage) => m.role === "assistant" && m.changes.length
  ? `${m.content}\n\n(Suggested a new ${m.changes.map(c => ASK_FIELDS[c.field].label.toLowerCase()).join(" and ")}.)`
  : m.role === "user" ? `[On the ${m.step} step] ${m.content}` : m.content;

export async function listAsk(projectId: string, cutId: string): Promise<AskMessage[]> {
  const store = await readSideFile<Store>(projectId, "production-chats", {});
  return Array.isArray(store[cutId]) ? store[cutId] : [];
}

export async function clearAsk(projectId: string, cutId: string): Promise<void> {
  await updateSideFile<Store>(projectId, "production-chats", {}, cur => { const next = { ...cur }; delete next[cutId]; return next; });
}

export async function askProduction(projectId: string, body: { cutId?: unknown; step?: unknown; message?: unknown }, signal?: AbortSignal): Promise<{ messages: AskMessage[]; provider: string }> {
  const text = typeof body.message === "string" ? body.message.trim().slice(0, 8000) : "";
  if (!text) throw new StorageError("Write a question or request first.", 400);
  const step: ProductionStepId = isStep(body.step) ? body.step : "script";
  const project = await readProject(projectId);
  const cut = findCut(project, body.cutId);
  const history = (await listAsk(projectId, cut.id)).slice(-HISTORY_FOR_MODEL);

  const { text: raw, provider } = await chat({
    system: systemPrompt(project, cut, step),
    messages: [...history.map(m => ({ role: m.role, content: replay(m) })), { role: "user" as const, content: `[On the ${step} step] ${text}` }],
    json: true,
    maxTokens: 8192,
    signal,
  });
  if (signal?.aborted) throw new StorageError("Cancelled.", 499);

  const parsed = parseJsonLoose(raw) as { reply?: unknown; changes?: unknown } | null;
  const reply = typeof parsed?.reply === "string" && parsed.reply.trim() ? parsed.reply.trim() : parsed ? "" : raw.trim();
  const changes = cleanChanges(parsed?.changes, STEP_AI[step].fields);
  if (!reply && !changes.length) throw new StorageError("The AI's answer was empty or unreadable. Try again or rephrase.", 502);

  const userMsg: AskMessage = { id: randomUUID(), role: "user", step, content: text, changes: [], createdAt: nowIso() };
  const aiMsg: AskMessage = { id: randomUUID(), role: "assistant", step, content: reply, changes, createdAt: nowIso() };
  const ids = new Set(project.storyCuts.map(c => c.id));
  const store = await updateSideFile<Store>(projectId, "production-chats", {}, cur => {
    const next: Store = {};
    for (const [id, msgs] of Object.entries(cur)) if (ids.has(id)) next[id] = msgs; // drop deleted productions
    next[cut.id] = [...(next[cut.id] ?? []), userMsg, aiMsg].slice(-MAX_MESSAGES);
    return next;
  });
  return { messages: store[cut.id], provider };
}
