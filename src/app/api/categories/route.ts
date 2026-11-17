import { NextResponse } from "next/server";
import { getCategories } from "@/lib/store";

// Public: the live, admin-managed category list. Used by the submit form,
// which is a client component and can't read Redis directly. Explicitly
// dynamic so an admin's add/rename/delete shows up immediately, never a
// build-time snapshot.
export const dynamic = "force-dynamic";

export async function GET() {
  const categories = await getCategories();
  return NextResponse.json({ categories });
}
