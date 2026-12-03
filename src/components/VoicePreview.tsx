"use client";
// ▶ Preview: plays a short sample of the chosen voice without creating a voiceover.
// The server makes each voice's sample once (Kokoro: a few seconds, locally) and caches it.
import { useEffect, useRef, useState } from "react";
import { trackMedia } from "./NowPlaying";

const loaded = new Map<string, string>(); // "provider/voice" → object URL (this browser tab)

export function VoicePreview({ providerId, voice, cloud }: { providerId: string; voice: string; cloud?: boolean }) {
  const [state, setState] = useState<"idle" | "loading" | "playing">("idle");
  const [error, setError] = useState("");
  const audio = useRef<HTMLAudioElement | null>(null);
  const key = `${providerId}/${voice}`;

  // Changing the voice stops the old sample.
  useEffect(() => () => { audio.current?.pause(); audio.current = null; }, [key]);
  useEffect(() => { setState("idle"); setError(""); }, [key]);

  async function play() {
    if (state === "playing") { audio.current?.pause(); setState("idle"); return; }
    if (!providerId || !voice) return;
    setError("");
    let url = loaded.get(key);
    if (!url) {
      setState("loading");
      try {
        const res = await fetch(`/api/voices/preview?provider=${encodeURIComponent(providerId)}&voice=${encodeURIComponent(voice)}`);
        if (!res.ok) {
          const data = await res.json().catch(() => ({})) as { error?: string };
          throw new Error(data.error || `Preview failed (${res.status})`);
        }
        url = URL.createObjectURL(await res.blob());
        loaded.set(key, url);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setState("idle");
        return;
      }
    }
    audio.current?.pause();
    const a = new Audio(url);
    audio.current = a;
    trackMedia(a, `Voice preview: ${voice}`);
    a.onended = () => setState("idle");
    a.onerror = () => { setState("idle"); setError("The browser couldn't play the sample."); };
    setState("playing");
    await a.play().catch(() => setState("idle"));
  }

  const first = !loaded.has(key);
  return (
    <span className="voice-preview">
      <button type="button" className="button secondary" disabled={!providerId || !voice || state === "loading"} onClick={() => void play()}
        title={first ? (cloud ? "Makes a short sample once (one free Gemini request), then plays it" : "Makes a short sample once (a few seconds), then plays it instantly") : "Play the sample"}>
        {state === "loading" ? "Preparing sample…" : state === "playing" ? "■ Stop" : "▶ Preview"}
      </button>
      {error && <small className="error-text">{error}</small>}
    </span>
  );
}
