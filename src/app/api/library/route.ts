import { NextResponse } from "next/server";
import { deleteVideos, libraryView, moveVideos } from "@/lib/server/library";
import { errorResponse } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** The Video Library (shared by all projects). */
export async function GET() {
  try {
    return NextResponse.json(await libraryView());
  } catch (e) {
    return errorResponse(e);
  }
}

/** Bulk actions: {action: "move", ids, collectionId} · {action: "delete", ids}. */
export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => ({}))) as { action?: unknown; ids?: unknown; collectionId?: unknown };
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string").slice(0, 1000) : [];
    if (!ids.length) return NextResponse.json({ error: "Choose at least one video." }, { status: 400 });
    if (body.action === "move") {
      const n = await moveVideos(ids, typeof body.collectionId === "string" && body.collectionId ? body.collectionId : null);
      return NextResponse.json({ moved: n });
    }
    if (body.action === "delete") return NextResponse.json({ deleted: await deleteVideos(ids) });
    return NextResponse.json({ error: "action must be move or delete." }, { status: 400 });
  } catch (e) {
    return errorResponse(e);
  }
}
