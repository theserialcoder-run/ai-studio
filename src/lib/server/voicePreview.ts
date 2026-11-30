// Voice previews: one short sample per voice, made on the first click and cached in
// data/voice-previews/<provider>/<voice>.wav, so choosing a voice never needs a full generation job.
// Server-only. Kokoro samples are local and free; a Gemini sample uses one free-tier request, once.
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { audioProvider } from "./ai/audio";
import { ProviderError } from "./ai/http";
import { processState } from "./processState";
import { dataRoot } from "./storage";

const SAFE = /^[A-Za-z0-9_.-]{1,60}$/;
const SAMPLE = "Every story begins with a single moment. This one begins in a quiet room, just before sunrise.";
const inFlight = processState("voicePreviews", () => new Map<string, Promise<string>>());

/** Path of the cached sample for this voice, generating it first if needed. */
export async function voicePreview(providerId: string, voice: string): Promise<string> {
  if (!SAFE.test(providerId) || !SAFE.test(voice)) throw new ProviderError("Invalid voice.", 400);
  const provider = audioProvider(providerId);
  if (!provider) throw new ProviderError("Unknown voice engine.", 404);
  const info = provider.info();
  if (!info.caps.voices.some(v => v.id === voice)) throw new ProviderError("Unknown voice.", 404);
  const file = path.join(dataRoot(), "voice-previews", providerId, `${voice}.wav`);
  if (existsSync(file)) return file;
  if (!info.configured) throw new ProviderError(`${info.label} isn't set up: ${info.setup}`, 400);
  const key = `${providerId}/${voice}`;
  const running = inFlight.get(key);
  if (running) return running;
  const job = (async () => {
    const r = await provider.generate({ text: SAMPLE, settings: { voice, speed: 1 } }, () => {});
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, r.data);
    await fs.rename(tmp, file);
    return file;
  })();
  inFlight.set(key, job);
  try {
    return await job;
  } finally {
    inFlight.delete(key);
  }
}
