import { NextResponse } from "next/server";
import { openKdenliveJob } from "@/lib/server/storycut";
import { errorResponse } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

/** {jobId} → opens that Kdenlive export in Kdenlive on this computer. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    const body = (await req.json().catch(() => ({}))) as { jobId?: unknown };
    await openKdenliveJob(id, String(body.jobId ?? ""));
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
