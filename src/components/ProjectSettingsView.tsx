"use client";
// Project settings: everything that belongs to the open project (name, type, description, style brief, export,
// delete). App-wide settings (AI providers, GPU) live in App settings.
import { PROJECT_KINDS, productionNoun } from "@/lib/production";
import { useStudio } from "./studio";

export function exportProjectJson(project: { name: string }) {
  const blob = new Blob([JSON.stringify(project, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "film"}-project.json`;
  a.click();
  URL.revokeObjectURL(url);
}

export function ProjectSettingsView() {
  const { ws, project, notify, go } = useStudio();
  const noun = productionNoun(project.kind);

  function deleteProject() {
    const typed = prompt(`This deletes “${project.name}”, its ${project.storyCuts.length} ${project.storyCuts.length === 1 ? noun.one : noun.many} and all of its files. It cannot be undone.\n\nType the project name to confirm:`);
    if (typed === null) return;
    if (typed.trim() !== project.name.trim()) { alert("The name didn't match, so nothing was deleted."); return; }
    ws.deleteProject(project.id).then(() => { notify("Project deleted."); go("Projects"); }, e => notify(e instanceof Error ? e.message : "Delete failed"));
  }

  return (
    <div className="content project-settings">
      <div className="section-head"><div><span className="eyebrow">{project.name.toUpperCase()}</span><h3>Project settings</h3><p>Everything here belongs to this project only. AI services and the GPU are in App settings.</p></div></div>

      <section className="panel">
        <h3>About this project</h3>
        <label>NAME<input className="field" value={project.name} onChange={e => ws.mutate(d => { d.name = e.target.value; }, "Renamed the project")} /></label>
        <span className="field-label">TYPE</span>
        <div className="chip-select" role="radiogroup" aria-label="Project type">
          {PROJECT_KINDS.map(k => (
            <button key={k.id} type="button" title={k.hint} className={`chip${project.kind === k.id ? " on" : ""}`} aria-pressed={project.kind === k.id}
              onClick={() => ws.mutate(d => { d.kind = k.id; }, `Made the project a ${k.label.toLowerCase()}`)}>{k.label}</button>
          ))}
        </div>
        <small className="muted">{PROJECT_KINDS.find(k => k.id === project.kind)?.hint}</small>
        <label>ONE-LINE DESCRIPTION<input className="field" maxLength={500} value={project.logline} onChange={e => ws.mutate(d => { d.logline = e.target.value; }, "Edited the project description")} placeholder="One sentence: what this channel, series or film is about" /></label>
      </section>

      <section className="panel">
        <h3>Style brief</h3>
        <p className="muted small">The look, tone, music, text style and recurring characters every {noun.one} shares. The AI reads it in every production step, and it is added to image and video prompts. You can also edit it in each {noun.one}&apos;s Brief step.</p>
        <textarea className="field plan-box" rows={12} maxLength={4000} aria-label="Style brief" value={project.style} onChange={e => ws.mutate(d => { d.style = e.target.value; }, "Edited the style brief")} />
        <small className="muted">{project.style.length.toLocaleString()} / 4,000 characters</small>
      </section>

      <section className="panel">
        <h3>Data</h3>
        <p className="muted small">Saved on this computer in <code>data/projects/{project.id}/</code>. The export is a JSON file with every record and file name, but not the files themselves.</p>
        <div className="button-row"><button className="button secondary" onClick={() => exportProjectJson(project)}>Export project (JSON)</button></div>
      </section>

      <section className="panel danger-panel">
        <h3>Delete project</h3>
        <p className="muted small">Removes this project with all its {noun.many}, characters, locations and files. Videos in the shared Footage library stay.</p>
        <div className="button-row"><button className="button secondary danger-text" onClick={deleteProject}>Delete this project…</button></div>
      </section>
    </div>
  );
}
