"use client";
// Story Cut job list for the open project. Finished results (scenes, descriptions,
// rendered videos) are imported into the project document exactly once.
import { useCallback, useEffect, useRef, useState } from "react";
import { assetUsage, nowIso, removeAsset } from "../projectModel";
import type { ID, Project } from "../types";
import type { StoryJobView } from "../storyCut";
import { aiApi } from "./ai";
import type { Workspace } from "./useWorkspace";

export function useStoryCuts(ws: Workspace) {
  const projectId = ws.project?.id ?? null;
  const [jobs, setJobs] = useState<StoryJobView[]>([]);
  const [tools, setTools] = useState<{ ok: boolean; error?: string; stock?: string | null } | null>(null);
  const importing = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    if (!projectId) return;
    try {
      const r = await aiApi.storyJobs(projectId);
      setJobs(r.jobs);
      setTools(r.tools);
    } catch { /* keep the last known list */ }
  }, [projectId]);

  useEffect(() => { importing.current.clear(); void refresh(); }, [refresh]);
  const running = jobs.some(j => j.status === "running");
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => { void refresh(); }, 3000);
    return () => clearInterval(t);
  }, [running, refresh]);

  const project = ws.project;
  const { mutate } = ws;
  useEffect(() => {
    if (!project) return;
    const hasResult = (j: StoryJobView) => !!(j.segments || j.output || j.lines || j.cast?.length || (j.descriptions && Object.keys(j.descriptions).length));
    // Failed jobs can carry partial results (e.g. scenes found before the AI hit a limit): keep those too.
    // "Find clips" only when its saved lines hold the whole script: a partial result of a re-split script is just
    // the first lines, and importing it replaced the whole script (and deleted the clips of every other line).
    const ready = jobs.filter(j => j.status !== "running" && hasResult(j) && !(j.kind === "stock" && j.status !== "succeeded" && !j.linesComplete) && !project.importedGenerationIds.includes(j.id) && !importing.current.has(j.id));
    for (const j of ready) {
      importing.current.add(j.id);
      const label = j.kind === "detect" ? `Found ${j.segments?.length ?? 0} scenes`
        : j.kind === "describe" ? `Described ${Object.keys(j.descriptions ?? {}).length} scenes`
        : j.kind === "auto" ? (j.lines ? `Found clips for ${j.lines.length} script lines` : "Saved partial results")
        : j.kind === "stock" ? `Found stock clips for ${j.lines?.length ?? 0} script lines`
        : j.kind === "check" ? "Checked each clip and pinned its moment"
        : j.kind === "restock" ? `Added stock clips for ${j.lines?.length ?? 0} weak lines`
        : j.kind === "imagine" ? `Added AI pictures for ${j.lines?.length ?? 0} weak lines`
        : j.kind === "ytclips" ? `Added YouTube clips for ${j.lines?.length ?? 0} weak lines`
        : j.kind === "kdenlive" && j.aiEdit ? "AI-selected clips for Kdenlive"
        : "Rendered a video";
      mutate(d => {
        const cut = d.storyCuts.find(c => c.id === j.cutId);
        if (cut) {
          if (j.assets) for (const a of j.assets) if (!d.assets.some(x => x.id === a.id)) d.assets.push(a);
          if (j.kind === "restock" || j.kind === "imagine" || j.kind === "ytclips") {
            // New stock scenes / AI pictures are added (never replacing the film's scenes), then only the weak lines change.
            for (const s of j.segments ?? []) if (!cut.segments.some(x => x.id === s.id)) cut.segments.push(s);
            for (const r of j.lines ?? []) {
              const l = cut.lines.find(x => x.id === r.id);
              if (l && r.visual) l.visual = r.visual; // restock marks lines no clip showed for an AI picture
              if (l && r.sceneId && r.sceneId !== l.sceneId && cut.segments.some(s => s.id === r.sceneId)) {
                Object.assign(l, { sceneId: r.sceneId, options: r.options.filter(id => cut.segments.some(s => s.id === id)), offset: r.offset, fit: r.fit, query: r.query, stock: r.stock });
                if (!r.fitNote) delete l.fitNote;
              }
            }
          } else if (j.segments) {
            const previous = cut.segments;
            cut.segments = j.segments;
            // Script lines keep their text; their scene picks pointed at the old scenes.
            for (const l of cut.lines) { l.sceneId = null; l.options = []; l.offset = 0; l.fit = ""; }
            if (j.kind === "stock") dropUnusedStock(d, previous.map(s => s.assetId));
          }
          if (j.descriptions) for (const s of cut.segments) if (j.descriptions[s.id]) s.description = j.descriptions[s.id];
          if (j.cast?.length) cut.cast = j.cast;
          if (j.lines && (j.kind === "check" || (j.kind === "kdenlive" && j.aiEdit))) {
            // Only the clip choices change; keep any text edits made while it ran.
            for (const r of j.lines) {
              const l = cut.lines.find(x => x.id === r.id);
              if (l && r.sceneId && cut.segments.some(s => s.id === r.sceneId)) Object.assign(l, { sceneId: r.sceneId, options: r.options, offset: r.offset, fit: r.fit, fitNote: r.fitNote });
            }
          } else if (j.lines && j.kind !== "restock" && j.kind !== "imagine" && j.kind !== "ytclips") {
            // Jobs that build the whole script (auto, stock). Restock returns only the lines it changed (handled above):
            // letting it through here replaced the full script with those few lines.
            // Stock jobs stay in stock mode (this used to switch every finished stock search to script mode).
            cut.lines = j.lines; cut.mode = j.kind === "stock" ? "stock" : "script";
          }
          if (j.output) {
            if (!d.assets.some(a => a.id === j.output!.id)) d.assets.push(j.output);
            if (!cut.outputAssetIds.includes(j.output.id)) cut.outputAssetIds.push(j.output.id);
          }
          cut.updatedAt = nowIso();
        } else if (j.output && !d.assets.some(a => a.id === j.output!.id)) {
          d.assets.push(j.output); // the cut was deleted; keep the video in the library
        }
        if (!d.importedGenerationIds.includes(j.id)) d.importedGenerationIds.push(j.id);
      }, `${label} for story cut “${j.cutTitle}”`);
    }
  }, [jobs, project, mutate]);

  return { jobs, tools, refresh };
}

/** Deletes downloaded stock/YouTube clips and AI pictures that nothing uses any more (their files go on the next save). */
export function dropUnusedStock(d: Project, assetIds: ID[]) {
  for (const id of new Set(assetIds)) {
    const a = d.assets.find(x => x.id === id);
    if (a && ["stock", "online-clip", "ai-image"].some(t => a.tags.includes(t)) && assetUsage(d, id).length === 0) removeAsset(d, id);
  }
}
