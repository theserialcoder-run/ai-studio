import { NextResponse } from "next/server";
import { createCollection } from "@/lib/server/library";
import { errorResponse } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Create a collection: {name} → 201 {collection}. */
export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => ({}))) as { name?: unknown };
    return NextResponse.json({ collection: await createCollection(typeof body.name === "string" ? body.name : "") }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
