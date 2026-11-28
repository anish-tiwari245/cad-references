// Server-only FTCScout helper: looks up each team's OPR (Offensive Power
// Rating) for the current season, falling back to last season if the team
// has no events yet this season. Only called from the admin "Refresh OPR
// data" action (src/app/api/admin/refresh-opr/route.ts) - a normal page load
// reads the Redis cache this writes to (src/lib/store.ts getOprForTeams),
// never FTCScout directly.
import type { TeamOprInfo } from "./store";

const FTCSCOUT_URL = "https://api.ftcscout.org/graphql";
const CURRENT_SEASON = 2026; // BioBuzz
const FALLBACK_SEASON = 2025;
const BATCH_SIZE = 40; // teams per GraphQL request, batched with aliases per FTCScout's guidance
const TIMEOUT_MS = 20_000;

export async function fetchOprForTeams(teamNumbers: number[]): Promise<TeamOprInfo[]> {
  const results: TeamOprInfo[] = [];

  for (let i = 0; i < teamNumbers.length; i += BATCH_SIZE) {
    const chunk = teamNumbers.slice(i, i + BATCH_SIZE);
    const query = `{ ${chunk
      .map(
        (n) =>
          `t${n}: teamByNumber(number: ${n}) { number name cur: quickStats(season: ${CURRENT_SEASON}) { tot { value } } fb: quickStats(season: ${FALLBACK_SEASON}) { tot { value } } }`
      )
      .join(" ")} }`;

    let res: Response;
    try {
      res = await fetch(FTCSCOUT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      for (const n of chunk) results.push({ teamNumber: n, opr: null, teamName: null, season: null });
      continue;
    }
    if (!res.ok) {
      for (const n of chunk) results.push({ teamNumber: n, opr: null, teamName: null, season: null });
      continue;
    }

    const json = (await res.json()) as {
      data?: Record<string, { number: number; name: string; cur: { tot: { value: number } } | null; fb: { tot: { value: number } } | null } | null>;
    };
    for (const n of chunk) {
      const team = json.data?.[`t${n}`];
      if (!team) {
        results.push({ teamNumber: n, opr: null, teamName: null, season: null });
      } else if (team.cur?.tot?.value != null) {
        results.push({ teamNumber: n, opr: team.cur.tot.value, teamName: team.name, season: CURRENT_SEASON });
      } else if (team.fb?.tot?.value != null) {
        results.push({ teamNumber: n, opr: team.fb.tot.value, teamName: team.name, season: FALLBACK_SEASON });
      } else {
        results.push({ teamNumber: n, opr: null, teamName: team.name, season: null });
      }
    }
  }

  return results;
}
