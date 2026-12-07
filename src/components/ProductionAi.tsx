"use client";
// Ask AI panel beside a production's steps: one conversation per production, aware of the current step.
// The AI suggests new text for fields; the creator applies each suggestion (with undo).
import { useEffect, useRef, useState } from "react";
import { aiApi } from "@/lib/client/ai";
import { ASK_FIELDS, PRODUCTION_STEPS, STEP_AI, type AskChange, type AskField, type AskMessage, type ProductionStepId } from "@/lib/production";
import type { ID } from "@/lib/types";

const PREVIEW_CHARS = 700;

export function ProductionAi({ projectId, cutId, step, values, llmReady, onApply, onClose }: {
  projectId: ID;
  cutId: ID;
  step: ProductionStepId;
  /** Current text of every field, to tell applied suggestions apart and to undo. */
  values: Record<AskField, string>;
  llmReady: boolean;
  onApply: (field: AskField, value: string) => void;
  onClose: () => void;
}) {
  const [messages, setMessages] = useState<AskMessage[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [undo, setUndo] = useState<{ field: AskField; value: string } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    let live = true;
    setLoaded(false);
    setMessages([]);
    setError("");
    setUndo(null);
    aiApi.askHistory(projectId, cutId)
      .then(m => { if (live) setMessages(m); }, e => { if (live) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (live) setLoaded(true); });
    return () => { live = false; abortRef.current?.abort(); };
  }, [projectId, cutId]);

  // Keep the newest message in view.
  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages.length, pending]);

  async function send() {
    const text = input.trim();
    if (!text || pending) return;
    setPending(text);
    setInput("");
    setError("");
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await aiApi.ask(projectId, { cutId, step, message: text }, ctrl.signal);
      setMessages(res.messages);
    } catch (e) {
      if (!ctrl.signal.aborted) {
        setError(e instanceof Error ? e.message : String(e));
        setInput(text); // give the text back so it can be sent again
      }
    } finally {
      setPending("");
      abortRef.current = null;
    }
  }

  function cancel() {
    abortRef.current?.abort();
    setInput(pending);
    setPending("");
  }

  async function clear() {
    if (!confirm("Clear this conversation? Applied changes stay.")) return;
    try {
      await aiApi.askClear(projectId, cutId);
      setMessages([]);
      setUndo(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function apply(c: AskChange) {
    const label = ASK_FIELDS[c.field].label.toLowerCase();
    const current = values[c.field];
    if (current.trim() && !confirm(`Replace your ${label} with the AI's version? You can undo it right after.`)) return;
    setUndo({ field: c.field, value: current });
    onApply(c.field, c.value);
  }

  function fillStarter(text: string) {
    setInput(text);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(text.length, text.length);
    });
  }

  const stepLabel = (id: ProductionStepId) => PRODUCTION_STEPS.find(s => s.id === id)?.label ?? id;
  const ai = STEP_AI[step];

  function renderChange(m: AskMessage, c: AskChange, i: number) {
    const key = `${m.id}:${i}`;
    const applied = values[c.field] === c.value;
    const long = c.value.length > PREVIEW_CHARS;
    const open = expanded.has(key);
    const where = ASK_FIELDS[c.field].scope === "project" ? " (whole project)" : "";
    return (
      <div key={key} className={`ask-change${applied ? " applied" : ""}`}>
        <div className="ask-change-head">
          <b>New {ASK_FIELDS[c.field].label.toLowerCase()}{where}</b>
          {applied && <span className="badge">Applied</span>}
        </div>
        {c.why && <small className="muted">{c.why}</small>}
        <pre className="ask-change-text">{long && !open ? `${c.value.slice(0, PREVIEW_CHARS)}…` : c.value}</pre>
        <div className="row-actions">
          {!applied && <button className="button primary" onClick={() => apply(c)}>Apply</button>}
          {long && <button className="text-button" onClick={() => setExpanded(s => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; })}>{open ? "Show less" : `Show all (${c.value.length.toLocaleString()} characters)`}</button>}
          <button className="text-button" onClick={() => void navigator.clipboard?.writeText(c.value)}>Copy</button>
        </div>
      </div>
    );
  }

  return (
    <aside className="panel ask-ai" aria-label="Ask AI">
      <div className="ask-ai-head">
        <div>
          <h3>Ask AI</h3>
          <small className="muted">Knows this video&apos;s script, plan, clips and sounds. You apply what you like.</small>
        </div>
        <span className="row-actions">
          {messages.length > 0 && <button className="text-button" disabled={!!pending} onClick={() => void clear()}>Clear</button>}
          <button className="tiny-button" onClick={onClose} aria-label="Close Ask AI">✕</button>
        </span>
      </div>

      {undo && (
        <div className="ask-undo">
          <small>Applied the new {ASK_FIELDS[undo.field].label.toLowerCase()}.</small>
          <button className="text-button" onClick={() => { onApply(undo.field, undo.value); setUndo(null); }}>Undo</button>
          <button className="tiny-button" aria-label="Dismiss" onClick={() => setUndo(null)}>✕</button>
        </div>
      )}

      <div className="ask-ai-messages" ref={listRef} aria-live="polite">
        {loaded && !messages.length && !pending && (
          <div className="chat-message assistant">
            <span>AI</span>
            <p>{ai.fields.length
              ? `Ask me anything about the ${stepLabel(step)} step. I can suggest a new ${ai.fields.map(f => ASK_FIELDS[f].label.toLowerCase()).join(" or ")} for you to apply.`
              : `Ask me anything about the ${stepLabel(step)} step. Here I give advice; nothing is changed.`}</p>
          </div>
        )}
        {messages.map(m => (
          <div key={m.id} className={`chat-message ${m.role}`}>
            <span>{m.role === "user" ? `YOU · ${stepLabel(m.step).toUpperCase()}` : "AI"}</span>
            {m.content && <p>{m.content}</p>}
            {m.changes.map((c, i) => renderChange(m, c, i))}
          </div>
        ))}
        {pending && <>
          <div className="chat-message user"><span>YOU · {stepLabel(step).toUpperCase()}</span><p>{pending}</p></div>
          <div className="chat-message assistant"><span>AI</span><p className="muted">Thinking… (long scripts can take up to a minute)</p></div>
        </>}
      </div>

      {error && <p className="error-text small">{error}</p>}
      {!llmReady && <p className="warn-text small">No AI key is set. Add GEMINI_API_KEY to .env.local and restart Wonderboy to use Ask AI.</p>}

      <div className="ask-ai-starters">
        {ai.starters.map(s => <button key={s} type="button" className="chip" onClick={() => fillStarter(s)}>{s}</button>)}
      </div>
      <form className="ask-ai-compose" onSubmit={e => { e.preventDefault(); void send(); }}>
        <textarea ref={inputRef} className="field" rows={3} value={input} disabled={!!pending} aria-label="Ask the AI"
          placeholder={`Ask about the ${stepLabel(step)} step… (Enter sends, Shift+Enter for a new line)`}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
        {pending
          ? <button type="button" className="button secondary" onClick={cancel}>Cancel</button>
          : <button className="button primary" disabled={!input.trim() || !llmReady}>Send</button>}
      </form>
    </aside>
  );
}
