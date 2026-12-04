"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWorkspace } from "@/lib/client/useWorkspace";
import { NowPlaying } from "@/components/NowPlaying";
import { useAi } from "@/lib/client/useAi";
import type { ID } from "@/lib/types";
import { AssetLibrary } from "@/components/AssetLibrary";
import { CharacterLibrary } from "@/components/CharacterLibrary";
import { CompanionView } from "@/components/CompanionView";
import { DashboardView } from "@/components/DashboardView";
import { GenerationStudio } from "@/components/GenerationStudio";
import { LocationLibrary } from "@/components/LocationLibrary";
import { ProjectsView } from "@/components/ProjectsView";
import { ScriptStudio } from "@/components/ScriptStudio";
import { SettingsView } from "@/components/SettingsView";
import { ProjectSettingsView } from "@/components/ProjectSettingsView";
import { ShotPlanner } from "@/components/ShotPlanner";
import { ProductionStudio } from "@/components/ProductionStudio";
import { VideoLibrary } from "@/components/VideoLibrary";
import { VoiceStudio } from "@/components/VoiceStudio";
import { Dropdown } from "@/components/Dropdown";
import { productionNoun } from "@/lib/production";
import { RENAMED_TABS, StudioContext, TAB_GROUPS, TABS, type StudioCtx, type Tab } from "@/components/studio";

const ICONS: Record<Tab, string> = {
  Home: "◫", Projects: "▦", Productions: "✂", "AI Companion": "✳", Script: "≡", Shots: "▤", Characters: "◉", Locations: "⌂",
  Assets: "◈", Footage: "▣", "Image Studio": "▧", "Video Studio": "▷", "Voice Studio": "♪", "App settings": "⚙", "Project settings": "⚙",
};
const ACTIVE_TAB_KEY = "wonderboy.activeTab";

export default function Home() {
  const ws = useWorkspace();
  const ai = useAi(ws);
  const [tab, setTab] = useState<Tab>("Home");
  const [tabRestored, setTabRestored] = useState(false);
  const tabRef = useRef<Tab>("Home");
  useEffect(() => { tabRef.current = tab; }, [tab]);
  const [notice, setNotice] = useState("Workspace · projects are saved on this computer");
  const [focusShotId, setFocusShotId] = useState<ID | null>(null);
  const [focusSceneId, setFocusSceneId] = useState<ID | null>(null);
  const [pendingSourceId, setPendingSourceId] = useState<ID | null>(null);

  useEffect(() => {
    let start: Tab = "Home";
    // A reload keeps the history entry, so prefer the tab it names.
    const fromHistory = (window.history.state as { tab?: string } | null)?.tab;
    const inHistory = TABS.find(candidate => candidate === fromHistory);
    try {
      const stored = localStorage.getItem(ACTIVE_TAB_KEY) ?? "";
      const saved = TABS.find(candidate => candidate === stored) ?? RENAMED_TABS[stored];
      if (saved) start = saved;
    } catch { /* local storage may be unavailable */ }
    if (inHistory) start = inHistory;
    setTab(start);
    window.history.replaceState({ ...(window.history.state ?? {}), tab: start }, "");
    setTabRestored(true);
    // Browser Back/Forward (and the mouse's back button) move between tabs. Productions keeps its own
    // open production and step in the same history entries.
    const onPop = (e: PopStateEvent) => {
      const t = TABS.find(candidate => candidate === (e.state as { tab?: string } | null)?.tab);
      if (t) setTab(t);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (!tabRestored) return;
    try { localStorage.setItem(ACTIVE_TAB_KEY, tab); } catch { /* local storage may be unavailable */ }
  }, [tab, tabRestored]);

  const selectTab = useCallback((next: Tab) => {
    if (tabRef.current !== next) window.history.pushState({ tab: next }, "");
    setTab(next);
    try { localStorage.setItem(ACTIVE_TAB_KEY, next); } catch { /* local storage may be unavailable */ }
  }, []);
  const go = useCallback((t: Tab) => selectTab(t), [selectTab]);
  const project = ws.project;

  const ctx = useMemo<StudioCtx | null>(() => project ? {
    ws, ai, project, notify: setNotice, go, focusShotId, setFocusShotId, focusSceneId, setFocusSceneId, pendingSourceId, setPendingSourceId,
  } : null, [ws, ai, project, go, focusShotId, focusSceneId, pendingSourceId]);

  // Without an open project only the Projects view is usable.
  const view: Tab = project ? tab : "Projects";

  const saveLabel = {
    idle: "● Saved", saved: "● Saved", saving: "● Saving…", error: "● Not saved", conflict: "● Conflict",
  }[ws.saveState];

  async function switchProject(id: string) {
    if (!id || id === project?.id) return;
    await ws.openProject(id);
    setFocusShotId(null);
    setFocusSceneId(null);
  }

  return (
    <main className="shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">W</span><div><b>WONDERBOY</b><small>AI PRODUCTION HOUSE</small></div></div>
        <div className="workspace-label">PROJECT</div>
        <Dropdown className="project-switcher" ariaLabel="Switch project" value={project?.id ?? ""} placeholder="No project open"
          leading={<span className="dot" />} disabled={ws.status !== "ready"} onChange={id => void switchProject(id)}
          options={ws.projects.map(p => ({
            value: p.id,
            label: (p.id === project?.id ? project.name : p.name) || "Untitled film",
            hint: `${p.counts.productions} ${p.counts.productions === 1 ? productionNoun(p.kind).one : productionNoun(p.kind).many} · ${p.counts.assets} file${p.counts.assets === 1 ? "" : "s"}`,
          }))} />
        <nav>
          {TAB_GROUPS.map(group => (
            <div key={group.title ?? "end"} className={group.title ? "nav-group" : "nav-group nav-group-end"} role="group" aria-label={group.title ?? "App settings"}>
              {group.title && <span className="nav-group-title">{group.title}</span>}
              {group.tabs.map(n => (
                <button key={n} className={view === n ? "nav-item active" : "nav-item"} onClick={() => selectTab(n)} disabled={!project && n !== "Projects"}>
                  <span className="nav-icon">{ICONS[n]}</span>{n}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom"><div className="status-dot" /> Saved on this computer <small>{ws.projects.length} project{ws.projects.length === 1 ? "" : "s"} · provider connections optional</small></div>
      </aside>

      <section className="main-area">
        <header className="topbar">
          <div><span className="eyebrow">{project ? project.name.toUpperCase() : "YOUR CREATIVE WORKSPACE"}</span><h1>{view}</h1></div>
          <div className="top-actions">
            {/* Views put their own buttons here with a portal (Productions: Ask AI). */}
            <span id="topbar-slot" className="topbar-slot" />
            {project && <span className={`save-state ${ws.saveState}`} title={ws.saveError || undefined}>{saveLabel}</span>}
          </div>
        </header>

        {(ws.saveState === "conflict" || ws.saveState === "error") && (
          <div className={`banner ${ws.saveState}`}>
            <span>{ws.saveError || "Changes could not be saved."}</span>
            {ws.saveState === "error"
              ? <button className="button secondary" onClick={() => void ws.saveNow()}>Retry save</button>
              : <button className="button secondary" onClick={() => { if (confirm("Reload the saved version? Your unsaved changes in this tab will be lost.")) void ws.reloadProject(); }}>Reload project</button>}
          </div>
        )}

        {ws.status === "loading" && <div className="content"><p className="muted">Loading your workspace…</p></div>}
        {ws.status === "error" && <div className="content"><div className="empty-state">Could not load projects: {ws.loadError}. Check that the dev server is running, then refresh.</div></div>}

        {ws.status === "ready" && view === "Projects" && <ProjectsView ws={ws} notify={setNotice} onOpened={t => selectTab(t)} />}

        {ws.status === "ready" && ctx && (
          <StudioContext.Provider value={ctx}>
            {view === "Home" && <DashboardView />}
            {view === "AI Companion" && <CompanionView key={ctx.project.id} />}
            {view === "Script" && <ScriptStudio key={ctx.project.id} />}
            {view === "Shots" && <ShotPlanner key={ctx.project.id} />}
            {view === "Characters" && <CharacterLibrary key={ctx.project.id} />}
            {view === "Locations" && <LocationLibrary key={ctx.project.id} />}
            {view === "Assets" && <AssetLibrary key={ctx.project.id} />}
            {view === "Footage" && <VideoLibrary key={`lib-${ctx.project.id}`} />}
            {view === "Image Studio" && <GenerationStudio key={`img-${ctx.project.id}`} mode="image" />}
            {view === "Video Studio" && <GenerationStudio key={`vid-${ctx.project.id}`} mode="video" />}
            {view === "Voice Studio" && <VoiceStudio key={`voice-${ctx.project.id}`} />}
            {view === "Productions" && <ProductionStudio key={`story-${ctx.project.id}`} />}
            {view === "App settings" && <SettingsView />}
            {view === "Project settings" && <ProjectSettingsView key={`settings-${ctx.project.id}`} />}
          </StudioContext.Provider>
        )}

        <NowPlaying project={project ?? null} />
        <footer className="footer"><span>WONDERBOY AI STUDIO · PRIVATE CREATIVE WORKSPACE</span><span>{notice}</span></footer>
      </section>
    </main>
  );
}
