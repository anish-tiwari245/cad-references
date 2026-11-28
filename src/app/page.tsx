import type { Metadata } from "next";
import SiteHeader from "@/components/SiteHeader";
import LibraryTabs from "@/components/LibraryTabs";
import { getEntries, getViewCounts, getCategories, getOprForTeams } from "@/lib/store";
import { getSeasonOptions, getPlatformOptions, getProgramOptions } from "@/lib/data";
import { CAD_PLATFORMS, PROGRAMS } from "@/lib/constants";
import { buildMetadata } from "@/lib/seo";

export const metadata: Metadata = buildMetadata({
  title: "FTC & FRC CAD Files Library | FTC CAD Base",
  description:
    "FTC and FRC CAD files from real teams: swerve drive, turret, intake, and linear slides designs. Search by season or mechanism, open in Onshape or Fusion 360.",
  path: "/",
});

// The library lives in Redis and the admin can change it any time, so render per request
// (approvals and deletions show up immediately).
export const dynamic = "force-dynamic";

export default async function Home() {
  const entries = await getEntries();
  // Resources (websites, doc galleries, spreadsheets, ...) live on their own
  // tab and don't have mechanism tags, so filter options only look at CAD files.
  const cadEntries = entries.filter((e) => e.kind !== "resource");
  const resourceEntries = entries.filter((e) => e.kind === "resource");
  const [viewsById, categories] = await Promise.all([getViewCounts(cadEntries.map((e) => e.id)), getCategories()]);
  // OPR is only ever read from the Redis cache here - never fetched from
  // FTCScout on a page load (see src/lib/opr.ts / the admin refresh action).
  const teamNumbers = [...new Set(cadEntries.filter((e) => e.teamNumber != null).map((e) => e.teamNumber as number))];
  const oprByTeam = await getOprForTeams(teamNumbers);
  const oprById: Record<string, number | null> = {};
  for (const e of cadEntries) oprById[e.id] = e.teamNumber != null ? (oprByTeam[e.teamNumber]?.opr ?? null) : null;
  const seasonOptions = getSeasonOptions(cadEntries);
  // The category filter always shows the full admin-managed list, in admin
  // order, even for a category with 0 files right now (picking it just
  // shows 0 results, same as any other filter combination with no matches).
  const mechanismOptions = categories;
  const platformOptions = getPlatformOptions(cadEntries, CAD_PLATFORMS);
  const programOptions = getProgramOptions(cadEntries, PROGRAMS);

  return (
    <main>
      <SiteHeader titleAs="h1" />

      <LibraryTabs
        cadEntries={cadEntries}
        viewsById={viewsById}
        oprById={oprById}
        resourceEntries={resourceEntries}
        seasonOptions={seasonOptions}
        mechanismOptions={mechanismOptions}
        platformOptions={platformOptions}
        programOptions={programOptions}
      />
    </main>
  );
}
