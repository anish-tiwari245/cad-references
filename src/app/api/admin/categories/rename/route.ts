import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { renameCategory } from "@/lib/store";

export async function POST(request: Request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;

  const body = await request.json().catch(() => null);
  if (!body || typeof body.oldName !== "string" || typeof body.newName !== "string") {
    return NextResponse.json({ ok: false, error: "Missing oldName or newName." }, { status: 400 });
  }

  const result = await renameCategory(body.oldName, body.newName);
  if (!result.ok) return NextResponse.json({ ok: false, error: result.error }, { status: 400 });
  return NextResponse.json({ ok: true, filesUpdated: result.filesUpdated });
}
