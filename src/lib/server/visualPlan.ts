// Scene plan for a production's pictures: the AI groups the script lines into scenes (one place, one outfit each)
// and writes one shot per line, saying whether it needs an AI picture or a stock clip. Nothing is saved here:
// the client applies the plan. Server-only.
import { randomUUID } from "node:crypto";
import type { ID, Project, StoryCut, VisualScene } from "../types";
import { parseJsonLoose } from "../proposals";
import { activeLlm, chat } from "./ai/llm";
import { readProject, StorageError } from "./storage";

const SYSTEM = `You are the director and storyboard artist of a narrated YouTube video. The narration is fixed; you plan what is on screen.
You get the channel's style brief, the main character (if any) and the numbered script lines.
Group neighbouring lines into SCENES: one place and one moment each (usually 3–8 lines; start a new scene when the story moves to another place or time). Every line belongs to exactly one scene, in script order.
For each scene write:
- "title": 2–5 words.
- "place": 15–40 words: the concrete setting, time of day and light, matching the style brief. Every line of the scene happens here, so keep it specific (e.g. "a small bedroom at night, unmade bed, warm bedside lamp, phone charger on the nightstand").
- "outfit": what the main character wears in this scene, 8–20 words. Keep the same outfit in every scene unless the story moves to another day; use the character's default clothing if given.
For each line write:
- "shot": 20–50 words: the framing (close-up, medium, wide, over the shoulder), what happens, the expression and the key props. Read idioms by meaning, never word by word ("regret being born" = cringing with embarrassment; "drop a joke in the group chat" = laughing nervously while typing). Call the main character "the main character": never a name or a description of their face or body (the app adds the look and the reference photos). Describe anyone else briefly ("a bored cashier"). No readable text, captions, logos, brands or celebrities. Vary the framing between neighbouring lines.
  Each shot is one real, filmable moment: never animated graphics, overlays, cartoon characters, evidence boards, red strings or on-screen messages (animated characters, text and effects from the style brief are added later in the edit, on top of the picture). Show a phone from behind or at an angle, never its screen.
- "visual": "picture" = the main character is on screen (drawn, later animated by the creator: expensive, so use it on purpose). "stock" = a real clip from a free stock-footage site.
THINK LIKE A DIRECTOR, line by line:
- Show the line's core idea, not its incidental nouns. "All you need is a quiet room, one tiny moment, and thirty seconds of overthinking" is about OVERTHINKING: show someone overthinking in a quiet room, not a clock.
- When the narration says "you", the main character IS "you". Never cut from the main character to a stranger who plays "you" in the next lines; that breaks who "you" is. A stock shot inside a "you" passage shows no face: hands, a back, an object, the place, a metaphor.
- Use the main character ("picture") for the hook (the first one or two lines), the turning points and big comic moments, and the final line or two. Everything else is "stock": about a third of the lines at most are "picture".
- This is a relatable comedy for YouTube, not an art film: every shot is LITERAL and instantly readable in one second. Never symbolic or poetic imagery (no fire, waves, sunsets, nature, animals or abstract textures standing for a feeling); if the narration names a thing as a joke, show that thing ("an overprotective bodyguard" = a bodyguard in dark glasses).
- Stock shots work best as: a stranger living the same thing ("everyone else is busy with their own moments"), people going about their day, or the punchline shown literally ("they just put their phone down to eat dinner" = people calmly eating). For stock lines, write the shot as something a stock site really has, with no main character in it.
- A comic overreaction ("your brain invents emergencies out of thin air") is the main character overreacting in a calm, ordinary place.
Return JSON only:
{"scenes":[{"title":"…","place":"…","outfit":"…","lines":[{"line":<number>,"visual":"picture","shot":"…"}]}]}`;

export interface VisualPlanResult {
  scenes: VisualScene[];
  lines: { id: ID; shot: string; visual: "picture" | "stock" }[];
  provider: string;
}

function characterText(project: Project, cut: StoryCut): string {
  const ch = project.characters.find(c => c.id === cut.characterId);
  if (!ch) return "MAIN CHARACTER: none chosen. If the lines address \"you\", the main character is an ordinary young adult.";
  return `MAIN CHARACTER: ${ch.name}${ch.clothing ? `. Default clothing: ${ch.clothing}` : ""}${ch.personality ? `. Personality: ${ch.personality}` : ""}`;
}

export async function planVisuals(projectId: string, body: { cutId?: unknown }, signal?: AbortSignal): Promise<VisualPlanResult> {
  const project = await readProject(projectId);
  const cut = project.storyCuts.find(c => c.id === body.cutId);
  if (!cut) throw new StorageError("That production no longer exists.", 404);
  const lines = cut.lines.filter(l => l.text.trim());
  if (!lines.length) throw new StorageError("Split the script into lines first (Find clips does that).", 400);
  if (!activeLlm()) throw new StorageError("Planning scenes needs an AI key (GEMINI_API_KEY in .env.local).", 400);

  const r = await chat({
    system: SYSTEM, json: true, maxTokens: 12000, judge: true, signal,
    messages: [{ role: "user", content: [
      `STYLE BRIEF:\n${project.style.trim().slice(0, 4000) || "(none: warm, cinematic, everyday settings)"}`,
      characterText(project, cut),
      `SCRIPT LINES:\n${lines.map((l, i) => `${i + 1}. ${l.text.trim()}`).join("\n")}`,
    ].join("\n\n") }],
  });
  const data = parseJsonLoose(r.text) as { scenes?: unknown } | null;
  const raw = Array.isArray(data?.scenes) ? data.scenes as Record<string, unknown>[] : [];

  // Every line exactly once, in order: lines the AI skipped join the scene before them.
  const sceneOf = new Map<number, number>();
  const shots = new Map<number, { shot: string; visual: "picture" | "stock" }>();
  const scenes: VisualScene[] = [];
  for (const s of raw) {
    const rows = Array.isArray(s.lines) ? s.lines as Record<string, unknown>[] : [];
    const idx = scenes.length;
    scenes.push({
      id: randomUUID(),
      title: typeof s.title === "string" ? s.title.trim().slice(0, 120) : `Scene ${idx + 1}`,
      place: typeof s.place === "string" ? s.place.trim().slice(0, 600) : "",
      outfit: typeof s.outfit === "string" ? s.outfit.trim().slice(0, 400) : "",
      lineIds: [],
    });
    for (const row of rows) {
      const n = Number(row.line) - 1;
      if (!(n >= 0 && n < lines.length) || sceneOf.has(n)) continue;
      sceneOf.set(n, idx);
      shots.set(n, {
        shot: typeof row.shot === "string" ? row.shot.replace(/\s+/g, " ").trim().slice(0, 800) : "",
        visual: row.visual === "stock" ? "stock" : "picture",
      });
    }
  }
  if (!scenes.length || !sceneOf.size) throw new StorageError("The AI's plan was empty or unreadable. Try again.", 502);
  let current = 0;
  lines.forEach((l, n) => {
    if (sceneOf.has(n)) current = Math.max(current, sceneOf.get(n)!);
    scenes[current].lineIds.push(l.id);
  });
  return {
    scenes: scenes.filter(s => s.lineIds.length),
    lines: lines.map((l, n) => ({ id: l.id, shot: shots.get(n)?.shot || l.text.trim(), visual: shots.get(n)?.visual ?? "picture" })),
    provider: r.provider,
  };
}
