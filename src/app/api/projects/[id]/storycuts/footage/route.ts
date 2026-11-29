import { NextResponse } from "next/server";
import { planSearches } from "@/lib/server/footage";
import { errorResponse } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

/** {cutId, notes?} → {searches: [{query, why}], links, by}: search queries for the cut's script (AI, or from the notes). */
export async function POST(req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    return NextResponse.json(await planSearches(id, await req.json().catch(() => ({}))));
  } catch (e) {
    return errorResponse(e);
  }
}
