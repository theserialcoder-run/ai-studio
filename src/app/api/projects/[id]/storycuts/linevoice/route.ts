import { promises as fs } from "node:fs";
import { errorResponse } from "@/lib/server/http";
import { lineVoiceFile } from "@/lib/server/storycut";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

/** GET ?cutId&lineId → that line's voice as WAV (made locally on the first request, then cached). */
export async function GET(req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    const url = new URL(req.url);
    const file = await lineVoiceFile(id, { cutId: url.searchParams.get("cutId"), lineId: url.searchParams.get("lineId") }, req.signal);
    const data = await fs.readFile(file);
    return new Response(new Uint8Array(data), { headers: { "content-type": "audio/wav", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  } catch (e) {
    return errorResponse(e);
  }
}
