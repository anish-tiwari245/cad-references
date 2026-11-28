import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { fetchOprForTeams } from "@/lib/opr";
import { getEntries, saveOprForTeams, setOprRefreshedAt } from "@/lib/store";

// Admin-only, manually triggered: the only place in the app that calls
// FTCScout. A normal page load only ever reads the cache this writes.
export async function POST(request: Request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;

  const entries = await getEntries();
  const teamNumbers = [...new Set(entries.filter((e) => e.kind === "cad" && e.teamNumber != null).map((e) => e.teamNumber as number))];

  if (teamNumbers.length === 0) {
    return NextResponse.json({ ok: true, teams: 0, withOpr: 0 });
  }

  const results = await fetchOprForTeams(teamNumbers);
  await saveOprForTeams(results);
  const refreshedAt = new Date().toISOString();
  await setOprRefreshedAt(refreshedAt);
  const withOpr = results.filter((r) => r.opr != null).length;

  return NextResponse.json({ ok: true, teams: teamNumbers.length, withOpr, refreshedAt });
}
