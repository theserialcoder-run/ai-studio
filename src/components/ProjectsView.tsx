"use client";
import { useState } from "react";
import { timeAgo } from "@/lib/projectModel";
import { PROJECT_KINDS, productionNoun } from "@/lib/production";
import type { ProjectKind } from "@/lib/types";
import type { Workspace } from "@/lib/client/useWorkspace";
import { EmptyState } from "./studio";

/** Project management. Works even when no project is open, so it doesn't use the studio context. */
export function ProjectsView({ ws, notify, onOpened }: { ws: Workspace; notify: (m: string) => void; onOpened: (tab: "Productions" | "Project settings") => void }) {
  const [name, setName] = useState("");
  const [logline, setLogline] = useState("");
  const [kind, setKind] = useState<ProjectKind>("channel");
  const [busy, setBusy] = useState(false);

  async function run(fn: () => Promise<unknown>, done?: string) {
    setBusy(true);
    try { await fn(); if (done) notify(done); } catch (e) { notify(e instanceof Error ? e.message : "Something went wrong"); } finally { setBusy(false); }
  }

  return (
    <div className="content">
      <div className="section-head"><div><span className="eyebrow">CHANNELS, SERIES AND FILMS</span><h3>Projects</h3><p>A project is a YouTube channel, a series or a film. It keeps its own productions, characters, locations and files.</p></div></div>
      <div className="projects-layout">
        <form className="panel" onSubmit={e => { e.preventDefault(); if (!name.trim()) return; void run(async () => { await ws.createProject({ name, kind, logline }); setName(""); setLogline(""); setKind("channel"); onOpened("Productions"); }, "Project created."); }}>
          <div className="panel-head"><h3>New project</h3></div>
          <span className="field-label">WHAT IS IT?</span>
          <div className="chip-select" role="radiogroup" aria-label="Project type">
            {PROJECT_KINDS.map(k => (
              <button key={k.id} type="button" title={k.hint} className={`chip${kind === k.id ? " on" : ""}`} aria-pressed={kind === k.id} onClick={() => setKind(k.id)}>{k.label}</button>
            ))}
          </div>
          <small className="muted">{PROJECT_KINDS.find(k => k.id === kind)?.hint}</small>
          <label>NAME<input className="field" value={name} onChange={e => setName(e.target.value)} placeholder={kind === "channel" ? "e.g. Brain Glitch" : kind === "series" ? "e.g. Tales from the Bus Stop" : "e.g. The Disturbance"} /></label>
          <label>LOGLINE<textarea className="field textarea-small" value={logline} onChange={e => setLogline(e.target.value)} placeholder={kind === "channel" ? "One sentence: what the channel is about" : "One sentence describing it"} /></label>
          <button className="button primary full" disabled={busy || !name.trim()}>Create project</button>
        </form>

        <div className="project-list">
          {ws.projects.length === 0 && <EmptyState>No projects yet. Create your first channel, series or film on the left.</EmptyState>}
          {ws.projects.map(p => {
            const active = ws.project?.id === p.id;
            return (
              <div key={p.id} className="project-card-wrap">
              <button type="button" className={`panel project-card${active ? " active" : ""}`} disabled={busy}
                title={active ? "Go to this project's productions" : "Open this project's productions"}
                onClick={() => void run(async () => { if (!active) await ws.openProject(p.id); onOpened("Productions"); })}>
                <span className="project-card-main">
                  <span className="project-card-name">{p.name}{active && <span className="badge">Open</span>}</span>
                  <span className="muted project-card-logline">{p.logline || "No logline yet."}</span>
                  <span className="meta-row">
                    <span>{PROJECT_KINDS.find(k => k.id === p.kind)?.label}</span>
                    <span>{p.counts.productions} {p.counts.productions === 1 ? productionNoun(p.kind).one : productionNoun(p.kind).many}</span>
                    {p.counts.scenes > 0 && <span>{p.counts.scenes} scenes</span>}{p.counts.shots > 0 && <span>{p.counts.shots} shots</span>}<span>{p.counts.characters} characters</span>
                    <span>{p.counts.locations} locations</span><span>{p.counts.assets} files</span><span>Updated {timeAgo(p.updatedAt)}</span>
                  </span>
                </span>
                <span className="project-card-go" aria-hidden="true">→</span>
              </button>
              <button type="button" className="project-card-gear" disabled={busy} title={`Settings for ${p.name}`} aria-label={`Settings for ${p.name}`}
                onClick={() => void run(async () => { if (!active) await ws.openProject(p.id); onOpened("Project settings"); })}>⚙ Settings</button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
