// Text model providers for the AI companion and script assistant. Server-only.
import type { LlmProviderInfo } from "../../ai/types";
import { env, errorDetail, explainHttpError, fetchOrThrow, ProviderError } from "./http";
import { processState } from "../processState";

/** `images` (base64 JPEG/PNG) are sent with the message to vision-capable models. */
export interface LlmMessage { role: "user" | "assistant"; content: string; images?: { mimeType: string; data: string }[] }
export interface LlmRequest {
  system: string; messages: LlmMessage[]; json?: boolean; maxTokens?: number;
  /** Called with a short status while waiting to retry a busy provider. */
  onRetry?: (message: string) => void;
  /** Aborts the request and any retry wait (e.g. the user pressed Cancel). */
  signal?: AbortSignal;
  /**
   * Judging calls (does this clip show the line?): never fall back to the lighter model, which approves almost
   * anything (Dec 2026: flash-lite rated 30/30 clips "good", including a passport check for "reading messages").
   * Waits longer instead, then fails so the job can be resumed.
   */
  judge?: boolean;
}

interface LlmProvider { info(): LlmProviderInfo; chat(req: LlmRequest, modelOverride?: string): Promise<string> }

/* ---------------------------------------------------------------- Gemini */
// generateContent is documented by Google as still fully supported (the newer
// Interactions API is recommended for new features). Key goes in a header.
const gemini: LlmProvider = {
  info: () => ({
    kind: "llm", id: "gemini", label: "Google Gemini", vendor: "Google AI Studio",
    model: env("GEMINI_TEXT_MODEL") || "gemini-3.8-flash",
    configured: !!env("GEMINI_API_KEY"), billing: "free-allocation",
    costNote: "Free tier with rate limits on current Flash models; paid tier if you enable billing in AI Studio.",
    requirements: ["GEMINI_API_KEY"],
    setup: "Create a key at aistudio.google.com → Get API key. Optional: GEMINI_TEXT_MODEL.",
    conditioning: "Text model.",
  }),
  async chat({ system, messages, json, maxTokens, signal }, modelOverride) {
    const key = env("GEMINI_API_KEY");
    if (!key) throw new ProviderError("Gemini is not configured. Add GEMINI_API_KEY to .env.local and restart.", 400);
    const model = modelOverride || gemini.info().model;
    const res = await fetchOrThrow("Gemini", `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST", signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map(m => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }, ...(m.images ?? []).map(i => ({ inline_data: { mime_type: i.mimeType, data: i.data } }))],
        })),
        generationConfig: { maxOutputTokens: maxTokens ?? 8192, ...(json ? { responseMimeType: "application/json" } : {}) },
      }),
    });
    const data = await res.json();
    const cand = data?.candidates?.[0];
    const text = (cand?.content?.parts ?? []).filter((p: { thought?: boolean }) => !p.thought).map((p: { text?: string }) => p.text ?? "").join("");
    if (json && cand?.finishReason === "MAX_TOKENS") throw new ProviderError(`Gemini's answer was cut off (it hit the length limit of ${maxTokens ?? 8192} tokens).`, 500);
    if (!text) {
      const reason = cand?.finishReason || data?.promptFeedback?.blockReason;
      throw new ProviderError(`Gemini returned no text${reason ? ` (reason: ${reason})` : ""}.`, 502);
    }
    return text;
  },
};

/* -------------------------------------------------- OpenAI-compatible APIs */
// Works with Hugging Face router (https://router.huggingface.co/v1), Groq,
// OpenRouter, Cloudflare (https://api.cloudflare.com/client/v4/accounts/<id>/ai/v1) …
const openaiCompatible: LlmProvider = {
  info: () => ({
    kind: "llm", id: "openai-compatible", label: "OpenAI-compatible endpoint", vendor: env("LLM_BASE_URL").replace(/^https?:\/\//, "").split("/")[0] || "not set",
    model: env("LLM_MODEL") || "(set LLM_MODEL)",
    configured: !!(env("LLM_BASE_URL") && env("LLM_API_KEY") && env("LLM_MODEL")), billing: "paid",
    costNote: "Depends on the service. Hugging Face Inference Providers bills per provider rate (free accounts no longer get monthly credits); Groq/OpenRouter offer limited free models.",
    requirements: ["LLM_BASE_URL", "LLM_API_KEY", "LLM_MODEL"],
    setup: "Set LLM_BASE_URL (…/v1), LLM_API_KEY and LLM_MODEL. Use LLM_PROVIDER=openai-compatible to prefer it over Gemini.",
    conditioning: "Text model.",
  }),
  async chat({ system, messages, json, maxTokens, signal }) {
    const i = openaiCompatible.info();
    if (!i.configured) throw new ProviderError("OpenAI-compatible endpoint is not configured (LLM_BASE_URL, LLM_API_KEY, LLM_MODEL).", 400);
    const res = await fetch(`${env("LLM_BASE_URL").replace(/\/$/, "")}/chat/completions`, {
      method: "POST", signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env("LLM_API_KEY")}` },
      body: JSON.stringify({
        model: i.model,
        max_tokens: maxTokens ?? 8192,
        messages: [
          { role: "system", content: system + (json ? "\nRespond with a single JSON object only." : "") },
          ...messages.map(m => (m.images?.length
            ? { role: m.role, content: [{ type: "text", text: m.content }, ...m.images.map(i => ({ type: "image_url", image_url: { url: `data:${i.mimeType};base64,${i.data}` } }))] }
            : { role: m.role, content: m.content })),
        ],
      }),
    }).catch(e => { throw new ProviderError(`Could not reach ${i.vendor}: ${e.message}`, 502); });
    if (!res.ok) throw explainHttpError(i.vendor, res.status, errorDetail(await res.text()));
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content;
    if (!text) throw new ProviderError(`${i.vendor} returned no text.`, 502);
    return String(text);
  },
};

const PROVIDERS = [gemini, openaiCompatible];

export function llmProviders(): LlmProviderInfo[] {
  return PROVIDERS.map(p => p.info());
}

export function activeLlm(): LlmProvider | null {
  const preferred = env("LLM_PROVIDER");
  const configured = PROVIDERS.filter(p => p.info().configured);
  return configured.find(p => p.info().id === preferred) ?? configured[0] ?? null;
}

// Busy or rate-limited providers (Gemini's free tier often answers 503 "high demand") are
// retried a few times. Text calls are free-tier/cheap; paid image/video jobs are never retried.
const RETRY_WAITS_S = [5, 15, 40];
/**
 * Judging calls never use the "lite" fallback (it rated every clip "good"). When the main model is busy they
 * rotate through other full Flash models (busy spells usually hit one model at a time), in rounds with
 * growing pauses: ~5 minutes in all before giving up.
 */
const JUDGE_ROUND_WAITS_S = [10, 30, 60, 120];
const judgeModels = (main: string) => [main, ...(env("GEMINI_JUDGE_MODELS") || "gemini-3.7-flash,gemini-3.6-flash,gemini-3.5-flash")
  .split(",").map(m => m.trim()).filter(m => /^[a-z0-9.-]+$/.test(m) && m !== main && !/lite/.test(m))];
const isTransient = (e: unknown) => e instanceof ProviderError && (e.status === 502 || e.status === 429);
const cancelled = () => new ProviderError("Cancelled.", 499);
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(cancelled());
  const t = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
  const stop = () => { clearTimeout(t); reject(cancelled()); };
  signal?.addEventListener("abort", stop, { once: true });
});

export async function chat(req: LlmRequest): Promise<{ text: string; provider: string }> {
  const p = activeLlm();
  if (!p) throw new ProviderError("No text AI provider is configured. Add GEMINI_API_KEY (free tier) to .env.local and restart — see docs/PROVIDERS.md.", 400);
  const info = p.info();
  if (req.judge && info.id === "gemini") return judgeChat(p, req);
  let lastError: unknown;
  const waits = RETRY_WAITS_S;
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    try {
      return { text: await p.chat(req), provider: `${info.label} · ${info.model}` };
    } catch (e) {
      if (req.signal?.aborted) throw cancelled();
      lastError = e;
      if (!isTransient(e) || attempt === waits.length) break;
      const wait = waits[attempt];
      req.onRetry?.(`${info.label} is busy; trying again in ${wait} s (attempt ${attempt + 2} of ${waits.length + 1})…`);
      await sleep(wait * 1000, req.signal);
    }
  }
  // Still busy: try Gemini's lighter model once (often has spare capacity). Keep the original error if it fails too.
  const fallback = env("GEMINI_FALLBACK_MODEL") || "gemini-3.5-flash-lite";
  if (!req.judge && info.id === "gemini" && isTransient(lastError) && fallback !== info.model && fallback !== "none") {
    req.onRetry?.(`${info.model} is still busy; trying ${fallback}…`);
    try {
      return { text: await p.chat(req, fallback), provider: `${info.label} · ${fallback} (fallback)` };
    } catch { if (req.signal?.aborted) throw cancelled(); /* else report the original error */ }
  }
  if (isTransient(lastError)) {
    throw new ProviderError(`${(lastError as Error).message} Wonderboy retried ${waits.length} times. Wait a few minutes and press the button again: finished work is kept.`, (lastError as ProviderError).status);
  }
  throw lastError;
}

/** Gemini models whose free quota ran out (model → time it should be back), shared by all jobs in this server. */
const usedUp = processState("geminiQuotaUsedUp", () => new Map<string, number>());

/** Gemini's free daily quotas reset at midnight Pacific time: 08:00 UTC (07:00 in summer; the later one is safe). */
function nextQuotaReset(now = Date.now()): number {
  const d = new Date(now);
  const reset = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8);
  return reset > now ? reset : reset + 24 * 3600_000;
}

/** When a 429 means a quota is used up: daily → until the reset; unnamed quota → 15 min; per-minute → null (just wait). */
function quotaBackAt(e: unknown): number | null {
  if (!(e instanceof ProviderError) || e.status !== 429) return null;
  if (/PerDay/i.test(e.message)) return nextQuotaReset();
  if (/PerMinute/i.test(e.message)) return null;
  return /quota/i.test(e.message) ? Date.now() + 15 * 60_000 : null;
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function allUsedUp(models: string[], lastError: unknown): ProviderError {
  const back = Math.min(...models.map(m => usedUp.get(m) ?? Date.now()));
  return new ProviderError(`Gemini's free limit is used up on every model Wonderboy may use for judging (${models.join(", ")}). `
    + `It is back around ${clock(back)} (daily limits reset at midnight Pacific time). Press Resume then: finished work is kept. `
    + `To remove the limit, enable billing for your Gemini API key in AI Studio (Flash is cheap; set a budget cap).`
    + `${lastError instanceof Error ? ` Last answer: ${lastError.message.slice(0, 300)}` : ""}`, 429);
}

/**
 * Judging on Gemini: the main model, then other full Flash models, round after round (never "lite").
 * A model whose free quota is used up is skipped (until its reset) instead of being retried.
 */
async function judgeChat(p: LlmProvider, req: LlmRequest): Promise<{ text: string; provider: string }> {
  const info = p.info();
  const models = judgeModels(info.model);
  const available = () => models.filter(m => (usedUp.get(m) ?? 0) <= Date.now());
  let lastError: unknown;
  for (let round = 0; round <= JUDGE_ROUND_WAITS_S.length; round++) {
    const list = available();
    if (!list.length) throw allUsedUp(models, lastError);
    for (const [k, model] of list.entries()) {
      try {
        const text = await p.chat(req, model === info.model ? undefined : model);
        return { text, provider: `${info.label} · ${model}${model === info.model ? "" : " (main model busy)"}` };
      } catch (e) {
        if (req.signal?.aborted) throw cancelled();
        lastError = e;
        const back = quotaBackAt(e);
        if (back) {
          usedUp.set(model, back);
          req.onRetry?.(`${model}: free limit used up (back around ${clock(back)}); skipping it${k < list.length - 1 ? `, trying ${list[k + 1]}` : ""}…`);
          continue;
        }
        if (!isTransient(e)) throw e;
        if (k < list.length - 1) req.onRetry?.(`${model} is busy; trying ${list[k + 1]}…`);
      }
    }
    if (!available().length) throw allUsedUp(models, lastError);
    if (round === JUDGE_ROUND_WAITS_S.length) break;
    const wait = JUDGE_ROUND_WAITS_S[round];
    req.onRetry?.(`All ${models.length} Gemini models are busy; trying again in ${wait} s (round ${round + 2} of ${JUDGE_ROUND_WAITS_S.length + 1})…`);
    await sleep(wait * 1000, req.signal);
  }
  throw new ProviderError(`${(lastError as Error).message} Wonderboy tried ${models.join(", ")} for about 5 minutes (judging never uses the "lite" models: they rate everything as good). Wait a while and press Resume: finished work is kept.`, (lastError as ProviderError).status);
}
