import { NextResponse } from "next/server";
import { libraryFile } from "@/lib/server/library";
import { errorResponse } from "@/lib/server/http";
import { fileResponse } from "@/lib/server/fileStream";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ vid: string }> };

/** Streams a library video (Range supported, so it can seek). */
export async function GET(req: Request, { params }: Ctx) {
  try {
    const { vid } = await params;
    const file = await libraryFile(vid);
    if (!file) return NextResponse.json({ error: "Video not found" }, { status: 404 });
    return fileResponse(req, file);
  } catch (e) {
    return errorResponse(e);
  }
}
