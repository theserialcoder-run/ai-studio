import { NextResponse } from "next/server";
import { importToProject, saveFromProject } from "@/lib/server/library";
import { errorResponse } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * {action: "import", videoIds} → {assets}: links library videos into the project (the client adds the records).
 * {action: "save", assetIds, collectionId?} → {links, added}: adds project videos to the library
 * (the client stores `links[assetId]` as the asset's libraryId).
 */
export async function POST(req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    const body = (await req.json().catch(() => ({}))) as { action?: unknown; videoIds?: unknown; assetIds?: unknown; collectionId?: unknown };
    if (body.action === "import") {
      const list = ids(body.videoIds);
      if (!list.length) return NextResponse.json({ error: "Choose at least one video." }, { status: 400 });
      return NextResponse.json({ assets: await importToProject(id, list) });
    }
    if (body.action === "save") {
      const list = ids(body.assetIds);
      if (!list.length) return NextResponse.json({ error: "Choose at least one video." }, { status: 400 });
      return NextResponse.json(await saveFromProject(id, list, typeof body.collectionId === "string" && body.collectionId ? body.collectionId : null));
    }
    return NextResponse.json({ error: "action must be import or save." }, { status: 400 });
  } catch (e) {
    return errorResponse(e);
  }
}
