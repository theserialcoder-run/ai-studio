import { NextResponse } from "next/server";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { addUpload, toView } from "@/lib/server/library";
import { errorResponse } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * Upload one video as the raw request body (not multipart), streamed straight to disk.
 * Query: ?name=<file name>&collection=<collection id>. → 201 {video, duplicate}
 */
export async function POST(req: Request) {
  try {
    const url = new URL(req.url);
    const name = url.searchParams.get("name") ?? "";
    const collection = url.searchParams.get("collection") || null;
    const r = await addUpload(req.body as WebReadableStream<Uint8Array> | null, name, collection);
    return NextResponse.json({ video: toView(r.video), duplicate: r.duplicate }, { status: r.duplicate ? 200 : 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
