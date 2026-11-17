// URL slugs for the indexable /category/[slug] and /season/[slug] pages.
// Season slugs are still built from the static SEASON_ORDER list, but
// mechanism category slugs now come from the admin-managed list in Redis
// (src/lib/store.ts), so a page always exists for every category and FTC
// season the site currently knows about.
import { SEASON_ORDER } from "./constants";
import { getCategories, getCategoryRedirectSlug } from "./store";
import { slugify } from "./slug";

interface SlugEntry {
  value: string;
  slug: string;
}

export const SEASON_SLUGS: SlugEntry[] = SEASON_ORDER.map((value) => ({ value, slug: slugify(value) }));

export async function getMechanismSlugs(): Promise<SlugEntry[]> {
  const categories = await getCategories();
  return categories.map((value) => ({ value, slug: slugify(value) }));
}

export async function mechanismTagFromSlug(slug: string): Promise<string | null> {
  const slugs = await getMechanismSlugs();
  return slugs.find((e) => e.slug === slug)?.value ?? null;
}

// For a slug that no longer matches any current category: the slug of the
// category it was renamed to, if any, so the old URL keeps working.
export async function resolveCategoryRedirect(slug: string): Promise<string | null> {
  return getCategoryRedirectSlug(slug);
}

export function seasonFromSlug(slug: string): string | null {
  return SEASON_SLUGS.find((e) => e.slug === slug)?.value ?? null;
}

export async function slugForMechanismTag(tag: string): Promise<string> {
  const slugs = await getMechanismSlugs();
  return slugs.find((e) => e.value === tag)?.slug ?? slugify(tag);
}

export function slugForSeason(season: string): string {
  return SEASON_SLUGS.find((e) => e.value === season)?.slug ?? slugify(season);
}
