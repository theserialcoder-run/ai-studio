import { NextResponse } from "next/server";
import { existsSync, statSync } from "node:fs";
import { libraryFramePath } from "@/lib/server/library";
import { errorResponse } from "@/lib/server/http";
import { fileResponse } from "@/lib/server/fileStream";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ name: string }> };

/** A library thumbnail or cached keyframe (JPEG). */
export async function GET(req: Request, { params }: Ctx) {
  try {
    const { name } = await params;
    const filePath = libraryFramePath(name);
    if (!filePath || !existsSync(filePath)) return NextResponse.json({ error: "Frame not found" }, { status: 404 });
    return fileResponse(req, { filePath, size: statSync(filePath).size, mimeType: "image/jpeg" });
  } catch (e) {
    return errorResponse(e);
  }
}
