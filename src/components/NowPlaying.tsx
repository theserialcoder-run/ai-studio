"use client";
// "Now playing" card in the bottom-right corner: lists every video/audio playing in the app (and open
// YouTube/Archive previews, whose playback can't be read from outside), with Show (scroll to it) and Pause.
import { useEffect, useState } from "react";
import type { Project } from "@/lib/types";

interface Playing { el: HTMLElement; label: string; kind: "media" | "embed" }

/** Media that isn't in the page (e.g. `new Audio()` voice samples) registers here to appear in the card. */
const detached = new Map<HTMLMediaElement, string>();
const listeners = new Set<() => void>();
export function trackMedia(el: HTMLMediaElement, label: string) {
  detached.set(el, label);
  const changed = () => listeners.forEach(l => l());
  el.addEventListener("play", changed);
  el.addEventListener("pause", changed);
  el.addEventListener("ended", () => { detached.delete(el); changed(); });
  changed();
}

function labelFor(el: HTMLElement, project: Project | null): string {
  const own = el.dataset.label || el.getAttribute("title") || el.getAttribute("aria-label");
  if (own) return own.replace(/^Preview:\s*/, "");
  const src = el instanceof HTMLMediaElement ? el.currentSrc || el.src : "";
  const asset = /\/files\/([A-Za-z0-9-]+)/.exec(src)?.[1];
  const name = asset && project?.assets.find(a => a.id === asset)?.name;
  if (name) return name;
  if (/\/api\/library\//.test(src)) return "Video Library video";
  return el instanceof HTMLAudioElement ? "Audio" : "Video";
}

/** Where on the page it is: the nearest panel heading, if any. */
function placeFor(el: HTMLElement): string {
  const panel = el.closest(".panel, .modal, details");
  const head = panel?.querySelector("h2, h3, summary");
  return head?.textContent?.replace(/\s+/g, " ").trim().slice(0, 60) ?? "";
}

function reveal(el: HTMLElement) {
  // Open any collapsed section that hides it, then scroll it into view and flash it.
  for (let p = el.parentElement; p; p = p.parentElement) if (p instanceof HTMLDetailsElement && !p.open) p.open = true;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.add("now-playing-flash");
  setTimeout(() => el.classList.remove("now-playing-flash"), 1800);
}

export function NowPlaying({ project }: { project: Project | null }) {
  const [items, setItems] = useState<Playing[]>([]);

  useEffect(() => {
    let frame = 0;
    let last = "";
    const update = () => {
      // Batched to one check per frame (the observer fires on every change in the page).
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; scan(); });
    };
    const scan = () => {
      const list: Playing[] = [];
      document.querySelectorAll<HTMLMediaElement>("video, audio").forEach(m => {
        if (!m.paused && !m.ended) list.push({ el: m, label: labelFor(m, project), kind: "media" });
      });
      for (const [m, label] of detached) if (!m.paused && !m.ended) list.push({ el: m, label, kind: "media" });
      document.querySelectorAll<HTMLIFrameElement>(".footage-player iframe").forEach(f => list.push({ el: f, label: labelFor(f, project), kind: "embed" }));
      const key = list.map(i => `${i.kind}:${i.label}`).join("|");
      const sameEls = list.length === current.length && list.every((i, k) => i.el === current[k]?.el);
      if (key === last && sameEls) return;
      last = key;
      current = list;
      setItems(list);
    };
    let current: Playing[] = [];
    // Media events don't bubble, but they can be caught on the way down (capture).
    const events = ["play", "playing", "pause", "ended", "emptied"];
    events.forEach(e => document.addEventListener(e, update, true));
    listeners.add(update);
    // Players appear and disappear as sections open and close.
    const observer = new MutationObserver(update);
    observer.observe(document.body, { childList: true, subtree: true });
    update();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      events.forEach(e => document.removeEventListener(e, update, true));
      listeners.delete(update);
      observer.disconnect();
    };
  }, [project]);

  if (!items.length) return null;
  const media = items.filter(i => i.kind === "media");
  return (
    <aside className="now-playing" aria-live="polite">
      <div className="now-playing-head">
        <span>{media.length ? "▶ Now playing" : "Preview open"}</span>
        {media.length > 1 && <button type="button" className="tiny-button" onClick={() => media.forEach(i => (i.el as HTMLMediaElement).pause())}>Pause all</button>}
      </div>
      {items.map((i, k) => {
        const place = i.el.isConnected ? placeFor(i.el) : "";
        return (
          <div key={k} className="now-playing-item">
            <span className="now-playing-label" title={i.label}>{i.label}{place && <small className="muted"> · {place}</small>}</span>
            <span className="now-playing-actions">
              {i.el.isConnected && <button type="button" className="tiny-button" onClick={() => reveal(i.el)}>Show</button>}
              {i.kind === "media" && <button type="button" className="tiny-button" onClick={() => (i.el as HTMLMediaElement).pause()}>Pause</button>}
            </span>
          </div>
        );
      })}
    </aside>
  );
}
