import { errorResponse } from "@/lib/server/http";
import { findVideoScenes } from "@/lib/server/storycut";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

/** POST {cutId, assetId, sensitivity?} → {segments}: every scene of that video (nothing saved; the client adds them). */
export async function POST(req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    return Response.json({ segments: await findVideoScenes(id, body, req.signal) });
  } catch (e) {
    return errorResponse(e);
  }
}
