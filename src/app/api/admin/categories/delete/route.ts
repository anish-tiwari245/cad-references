import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { deleteCategory } from "@/lib/store";

export async function POST(request: Request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;

  const body = await request.json().catch(() => null);
  if (!body || typeof body.name !== "string") {
    return NextResponse.json({ ok: false, error: "Missing name." }, { status: 400 });
  }

  const result = await deleteCategory(body.name);
  if (!result.ok) return NextResponse.json({ ok: false, error: result.error }, { status: 400 });
  return NextResponse.json({ ok: true, filesUpdated: result.filesUpdated });
}
