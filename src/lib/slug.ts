// Shared slug algorithm for category and season URLs. Pulled out of
// categories.ts so store.ts can use the same rule when recording a redirect
// for a renamed category.
export function slugify(value: string): string {
  return value
    .replace(/['’]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
