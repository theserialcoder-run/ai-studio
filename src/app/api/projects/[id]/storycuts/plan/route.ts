import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/server/http";
import { planVisuals } from "@/lib/server/visualPlan";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

/** POST {cutId} → {scenes, lines: [{id, shot, visual}], provider}: the AI's scene plan. Nothing is saved; the client applies it. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    return NextResponse.json(await planVisuals(id, body, req.signal));
  } catch (e) {
    return errorResponse(e);
  }
}
