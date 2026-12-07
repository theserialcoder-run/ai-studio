import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/server/http";
import { splitVoiceover } from "@/lib/server/voiceover";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

/** POST {assetId, lines: [{id, text}]} → {ranges: [{lineId, start, end}], check, duration, notes}: the voiceover matched to the lines. Nothing is saved; the client applies it. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    return NextResponse.json(await splitVoiceover(id, body, req.signal));
  } catch (e) {
    return errorResponse(e);
  }
}
