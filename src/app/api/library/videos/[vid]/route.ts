import { NextResponse } from "next/server";
import { deleteVideos, editVideo, toView } from "@/lib/server/library";
import { errorResponse } from "@/lib/server/http";
import type { LibraryVideoEdit } from "@/lib/library";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ vid: string }> };

/** Edit title, collection, tags, notes, licence, source link or author. */
export async function PATCH(req: Request, { params }: Ctx) {
  try {
    const { vid } = await params;
    const body = (await req.json().catch(() => ({}))) as LibraryVideoEdit;
    return NextResponse.json({ video: toView(await editVideo(vid, body)) });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(_req: Request, { params }: Ctx) {
  try {
    const { vid } = await params;
    const n = await deleteVideos([vid]);
    if (!n) return NextResponse.json({ error: "That video is not in the library." }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
