import { NextResponse } from "next/server";
import { findFile, isValidId } from "@/lib/server/storage";
import { errorResponse } from "@/lib/server/http";
import { fileResponse } from "@/lib/server/fileStream";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string; assetId: string }> };

/** Streams an uploaded file. Supports HTTP Range so videos can seek. */
export async function GET(req: Request, { params }: Ctx) {
  try {
    const { id, assetId } = await params;
    if (!isValidId(id) || !isValidId(assetId)) return NextResponse.json({ error: "Invalid id" }, { status: 400 });
    const file = await findFile(id, assetId);
    if (!file) return NextResponse.json({ error: "File not found" }, { status: 404 });
    return fileResponse(req, file); // asset files never change
  } catch (e) {
    return errorResponse(e);
  }
}
