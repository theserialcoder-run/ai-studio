import { NextResponse } from "next/server";
import { statSync } from "node:fs";
import { voicePreview } from "@/lib/server/voicePreview";
import { errorResponse } from "@/lib/server/http";
import { fileResponse } from "@/lib/server/fileStream";

export const dynamic = "force-dynamic";

/** ?provider=&voice= → a short WAV sample of that voice (made once, then cached). */
export async function GET(req: Request) {
  try {
    const q = new URL(req.url).searchParams;
    const provider = q.get("provider") ?? "", voice = q.get("voice") ?? "";
    if (!provider || !voice) return NextResponse.json({ error: "provider and voice are required." }, { status: 400 });
    const filePath = await voicePreview(provider, voice);
    return fileResponse(req, { filePath, size: statSync(filePath).size, mimeType: "audio/wav" }, "private, max-age=86400");
  } catch (e) {
    return errorResponse(e);
  }
}
