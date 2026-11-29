import { NextResponse } from "next/server";
import { searchFootage } from "@/lib/server/footage";
import { errorResponse } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** {query, youtube?, archive?, ccOnly?, limit?} → {results, errors}. Searches only; nothing is downloaded. */
export async function POST(req: Request) {
  try {
    return NextResponse.json(await searchFootage(await req.json().catch(() => ({}))));
  } catch (e) {
    return errorResponse(e);
  }
}
