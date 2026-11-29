import { NextResponse } from "next/server";
import { cancelDownload, listDownloads, retryDownload, startDownloads } from "@/lib/server/footage";
import { installYtdlp, ytdlpStatus } from "@/lib/server/ytdlp";
import { errorResponse } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Downloads into the Video Library (+ live progress) and the yt-dlp status. */
export async function GET(req: Request) {
  try {
    const fresh = new URL(req.url).searchParams.get("check") === "1";
    return NextResponse.json({ downloads: await listDownloads(), ytdlp: await ytdlpStatus(fresh) });
  } catch (e) {
    return errorResponse(e);
  }
}

/**
 * {action: "start", items: [{url, title?, thumb?, author?, license?, query?}], maxHeight, collectionId?, projectId?, cutId?}
 * {action: "cancel" | "retry", id} · {action: "install-ytdlp"} (downloads the latest official yt-dlp into data/bin)
 */
export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => ({}))) as { action?: unknown; id?: unknown; items?: unknown; maxHeight?: unknown; collectionId?: unknown; projectId?: unknown; cutId?: unknown };
    if (body.action === "start") return NextResponse.json({ downloads: await startDownloads(body) }, { status: 202 });
    if (body.action === "cancel") { await cancelDownload(String(body.id ?? "")); return NextResponse.json({ ok: true }); }
    if (body.action === "retry") return NextResponse.json({ downloads: await retryDownload(String(body.id ?? "")) }, { status: 202 });
    if (body.action === "install-ytdlp") return NextResponse.json({ ytdlp: await installYtdlp() });
    return NextResponse.json({ error: "action must be start, cancel, retry or install-ytdlp." }, { status: 400 });
  } catch (e) {
    return errorResponse(e);
  }
}
