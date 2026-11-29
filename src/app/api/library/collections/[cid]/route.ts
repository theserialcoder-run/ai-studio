import { NextResponse } from "next/server";
import { deleteCollection, renameCollection } from "@/lib/server/library";
import { errorResponse } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ cid: string }> };

/** Rename: {name}. */
export async function PATCH(req: Request, { params }: Ctx) {
  try {
    const { cid } = await params;
    const body = (await req.json().catch(() => ({}))) as { name?: unknown };
    return NextResponse.json({ collection: await renameCollection(cid, typeof body.name === "string" ? body.name : "") });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Delete the collection; its videos become unsorted. */
export async function DELETE(_req: Request, { params }: Ctx) {
  try {
    const { cid } = await params;
    await deleteCollection(cid);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
