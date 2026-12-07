import { NextResponse } from "next/server";
import { askProduction, clearAsk, listAsk } from "@/lib/server/productionAi";
import { errorResponse } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

/** ?cutId= → {messages}: the production's Ask AI conversation. */
export async function GET(req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    return NextResponse.json({ messages: await listAsk(id, new URL(req.url).searchParams.get("cutId") ?? "") });
  } catch (e) {
    return errorResponse(e);
  }
}

/** {cutId, step, message} → {messages, provider}. Suggestions come back as `changes`; nothing is applied here. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    return NextResponse.json(await askProduction(id, await req.json().catch(() => ({})), req.signal));
  } catch (e) {
    return errorResponse(e);
  }
}

/** ?cutId= → clears the conversation. */
export async function DELETE(req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    await clearAsk(id, new URL(req.url).searchParams.get("cutId") ?? "");
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
