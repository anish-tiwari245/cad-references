// Server-only data layer. Redis (Upstash) is the source of truth for the
// library; data/cad-files.json is only the seed and the fallback if Redis is
// unreachable, so the public site never goes blank.
import { Redis } from "@upstash/redis";
import bundledEntries from "../../data/cad-files.json";
import { MECHANISM_TAGS } from "./constants";
import { slugify } from "./slug";
import type { CadEntry, PendingSubmission } from "./types";

const ENTRIES_KEY = "cad:entries"; // hash: id -> CadEntry
const ORDER_KEY = "cad:order"; // list of ids, display order (first = shown first)
const PENDING_KEY = "cad:pending"; // hash: id -> PendingSubmission
const VIEWS_KEY = "cad:views"; // hash: id -> view count, separate from ENTRIES_KEY so hincrby stays atomic
const CATEGORIES_KEY = "cad:categories"; // list of category names, display order (admin-managed)
const CATEGORY_REDIRECTS_KEY = "cad:category-redirects"; // hash: old slug -> current slug, for renamed categories
const CATEGORY_FALLBACK = "Misc"; // where a file lands if its only category is deleted
const thumbKey = (id: string) => `cad:thumb:${id}`; // fetched Onshape thumbnail, base64

let client: Redis | null | undefined;

export function getRedis(): Redis | null {
  if (client !== undefined) return client;
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  client = url && token ? new Redis({ url, token }) : null;
  return client;
}

function requireRedis(): Redis {
  const redis = getRedis();
  if (!redis) throw new Error("Redis is not configured (KV_REST_API_URL / KV_REST_API_TOKEN).");
  return redis;
}

export async function getEntries(): Promise<CadEntry[]> {
  const redis = getRedis();
  if (redis) {
    try {
      const ids = await redis.lrange<string>(ORDER_KEY, 0, -1);
      if (ids.length > 0) {
        const byId = await redis.hmget<Record<string, CadEntry>>(ENTRIES_KEY, ...ids);
        if (byId) return ids.map((id) => byId[id]).filter((e): e is CadEntry => Boolean(e));
      }
    } catch (err) {
      console.error("[store] Redis read failed, falling back to bundled data:", err);
    }
  }
  return bundledEntries as CadEntry[];
}

export async function getPending(): Promise<PendingSubmission[]> {
  const redis = requireRedis();
  const all = await redis.hgetall<Record<string, PendingSubmission>>(PENDING_KEY);
  return Object.values(all ?? {}).sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
}

export async function addPending(input: Omit<PendingSubmission, "id" | "submittedAt">): Promise<PendingSubmission> {
  const redis = requireRedis();
  const submission: PendingSubmission = {
    ...input,
    id: `sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    submittedAt: new Date().toISOString(),
  };
  await redis.hset(PENDING_KEY, { [submission.id]: submission });
  return submission;
}

export async function getPendingById(id: string): Promise<PendingSubmission | null> {
  return (await requireRedis().hget<PendingSubmission>(PENDING_KEY, id)) ?? null;
}

export async function declinePending(id: string): Promise<boolean> {
  const redis = requireRedis();
  const removed = (await redis.hdel(PENDING_KEY, id)) > 0;
  await redis.del(thumbKey(id));
  return removed;
}

// Publishes a pending submission as a library entry (new entries go first)
// and removes it from the pending queue in one atomic transaction.
export async function approvePending(pendingId: string, entry: CadEntry): Promise<void> {
  const tx = requireRedis().multi();
  tx.hset(ENTRIES_KEY, { [entry.id]: entry });
  tx.lpush(ORDER_KEY, entry.id);
  tx.hdel(PENDING_KEY, pendingId);
  await tx.exec();
}

// Publishes an entry the admin created directly (no submission involved).
export async function addEntry(entry: CadEntry): Promise<void> {
  const tx = requireRedis().multi();
  tx.hset(ENTRIES_KEY, { [entry.id]: entry });
  tx.lpush(ORDER_KEY, entry.id);
  await tx.exec();
}

export async function getEntry(id: string): Promise<CadEntry | null> {
  return (await requireRedis().hget<CadEntry>(ENTRIES_KEY, id)) ?? null;
}

// Replaces an entry in place; its position in the list is unchanged.
export async function updateEntry(entry: CadEntry): Promise<void> {
  await requireRedis().hset(ENTRIES_KEY, { [entry.id]: entry });
}

export async function entryExists(id: string): Promise<boolean> {
  return (await requireRedis().hexists(ENTRIES_KEY, id)) === 1;
}

export async function deleteEntry(id: string): Promise<boolean> {
  const tx = requireRedis().multi();
  tx.hdel(ENTRIES_KEY, id);
  tx.lrem(ORDER_KEY, 0, id);
  tx.del(thumbKey(id));
  const [removed] = await tx.exec<[number, number, number]>();
  return removed > 0;
}

export interface StoredThumbnail {
  contentType: string;
  data: string; // base64
  v: number; // version, used to bust the browser cache when re-fetched
}

// ttlSeconds is for images fetched before anything owns them (an admin filling
// in the "add a file" form); they expire if the form is abandoned.
export async function saveThumbnail(
  id: string,
  thumb: Omit<StoredThumbnail, "v">,
  ttlSeconds?: number
): Promise<StoredThumbnail> {
  const stored: StoredThumbnail = { ...thumb, v: Date.now() };
  const redis = requireRedis();
  if (ttlSeconds) await redis.set(thumbKey(id), stored, { ex: ttlSeconds });
  else await redis.set(thumbKey(id), stored);
  return stored;
}

export async function persistThumbnail(id: string): Promise<void> {
  await requireRedis().persist(thumbKey(id));
}

export async function getThumbnail(id: string): Promise<StoredThumbnail | null> {
  return (await requireRedis().get<StoredThumbnail>(thumbKey(id))) ?? null;
}

export async function deleteThumbnail(id: string): Promise<void> {
  await requireRedis().del(thumbKey(id));
}

export const thumbnailPath = (id: string, v: number) => `/api/thumb/${id}?v=${v}`;

// Bulk-reads view counts for a page of entries in one round trip. Missing
// counts (never viewed yet) come back as 0 rather than undefined.
export async function getViewCounts(ids: string[]): Promise<Record<string, number>> {
  if (ids.length === 0) return {};
  const redis = getRedis();
  if (!redis) return {};
  try {
    const counts = await redis.hmget<Record<string, number>>(VIEWS_KEY, ...ids);
    const result: Record<string, number> = {};
    for (const id of ids) result[id] = Number(counts?.[id] ?? 0);
    return result;
  } catch (err) {
    console.error("[store] Redis view count read failed:", err);
    return {};
  }
}

export async function incrementViewCount(id: string): Promise<number> {
  return requireRedis().hincrby(VIEWS_KEY, id, 1);
}

// Cached FTCScout OPR per team number. Kept indefinitely - the last known
// value stays until the next refresh overwrites it, rather than expiring and
// leaving cards with no OPR. A page load only ever reads this (one cheap
// Redis round trip, no external HTTP) - only the admin "Refresh OPR data"
// action (src/lib/opr.ts) ever calls FTCScout and writes here, so a normal
// request never pays for that network call.
const OPR_PREFIX = "cad:opr:";
const OPR_REFRESHED_AT_KEY = "cad:opr-refreshed-at"; // ISO timestamp of the last successful refresh

export interface TeamOprInfo {
  teamNumber: number;
  opr: number | null;
  teamName: string | null;
  season: number | null;
}

export async function getOprForTeams(teamNumbers: number[]): Promise<Record<number, TeamOprInfo | null>> {
  if (teamNumbers.length === 0) return {};
  const redis = getRedis();
  if (!redis) return {};
  try {
    const values = await redis.mget<(TeamOprInfo | null)[]>(...teamNumbers.map((n) => `${OPR_PREFIX}${n}`));
    const result: Record<number, TeamOprInfo | null> = {};
    teamNumbers.forEach((n, i) => {
      result[n] = values[i] ?? null;
    });
    return result;
  } catch (err) {
    console.error("[store] Redis OPR read failed:", err);
    return {};
  }
}

export async function saveOprForTeams(results: TeamOprInfo[]): Promise<void> {
  if (results.length === 0) return;
  const redis = requireRedis();
  const pipeline = redis.pipeline();
  for (const r of results) pipeline.set(`${OPR_PREFIX}${r.teamNumber}`, r);
  await pipeline.exec();
}

export async function getOprRefreshedAt(): Promise<string | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    return (await redis.get<string>(OPR_REFRESHED_AT_KEY)) ?? null;
  } catch (err) {
    console.error("[store] Redis OPR refresh-time read failed:", err);
    return null;
  }
}

export async function setOprRefreshedAt(iso: string): Promise<void> {
  await requireRedis().set(OPR_REFRESHED_AT_KEY, iso);
}

// The admin-managed category list. Seeded from the hardcoded MECHANISM_TAGS
// the first time it's read, so it starts out identical to what the site
// already showed; from then on Redis is the source of truth and MECHANISM_TAGS
// is only a fallback if Redis is unreachable.
export async function getCategories(): Promise<string[]> {
  const redis = getRedis();
  if (!redis) return MECHANISM_TAGS;
  try {
    const existing = await redis.lrange<string>(CATEGORIES_KEY, 0, -1);
    if (existing.length > 0) return existing;
    await redis.rpush(CATEGORIES_KEY, ...MECHANISM_TAGS);
    return MECHANISM_TAGS;
  } catch (err) {
    console.error("[store] Redis category read failed, falling back to the static list:", err);
    return MECHANISM_TAGS;
  }
}

// A slug that no longer matches any current category is checked against this
// before giving up, so a rename's old URL keeps working.
export async function getCategoryRedirectSlug(oldSlug: string): Promise<string | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    return (await redis.hget<string>(CATEGORY_REDIRECTS_KEY, oldSlug)) ?? null;
  } catch {
    return null;
  }
}

export async function countFilesUsingCategory(name: string): Promise<number> {
  const entries = await getEntries();
  return entries.filter((e) => e.tags.includes(name)).length;
}

type CategoryResult = { ok: true; filesUpdated: number } | { ok: false; error: string };

export async function addCategory(name: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "Name is required." };
  if (trimmed.length > 60) return { ok: false, error: "Keep the name under 60 characters." };

  const categories = await getCategories();
  if (categories.some((c) => c.toLowerCase() === trimmed.toLowerCase())) {
    return { ok: false, error: "That category already exists." };
  }
  if (categories.some((c) => slugify(c) === slugify(trimmed))) {
    return { ok: false, error: "That name's URL would collide with an existing category." };
  }

  await requireRedis().rpush(CATEGORIES_KEY, trimmed);
  return { ok: true };
}

// Renames the category everywhere it's used and records a slug redirect
// (collapsing any earlier redirect that pointed at this category's old slug,
// so a chain of renames never needs more than one hop).
export async function renameCategory(oldName: string, newName: string): Promise<CategoryResult> {
  const trimmed = newName.trim();
  if (!trimmed) return { ok: false, error: "Name is required." };
  if (trimmed.length > 60) return { ok: false, error: "Keep the name under 60 characters." };
  if (oldName === CATEGORY_FALLBACK && trimmed !== CATEGORY_FALLBACK) {
    return { ok: false, error: `"${CATEGORY_FALLBACK}" can't be renamed - it's the fallback for files that lose their last category.` };
  }

  const categories = await getCategories();
  const idx = categories.indexOf(oldName);
  if (idx === -1) return { ok: false, error: "That category no longer exists." };
  if (trimmed.toLowerCase() !== oldName.toLowerCase() && categories.some((c, i) => i !== idx && c.toLowerCase() === trimmed.toLowerCase())) {
    return { ok: false, error: "Another category already has that name." };
  }

  const redis = requireRedis();
  await redis.lset(CATEGORIES_KEY, idx, trimmed);

  const entries = await getEntries();
  const touched = entries.filter((e) => e.tags.includes(oldName) || e.primaryCategory === oldName);
  for (const entry of touched) {
    const tags = entry.tags.map((t) => (t === oldName ? trimmed : t));
    const primaryCategory = entry.primaryCategory === oldName ? trimmed : entry.primaryCategory;
    await updateEntry({ ...entry, tags, primaryCategory });
  }

  const oldSlug = slugify(oldName);
  const newSlug = slugify(trimmed);
  if (oldSlug !== newSlug) {
    const existingRedirects = (await redis.hgetall<Record<string, string>>(CATEGORY_REDIRECTS_KEY)) ?? {};
    const updates: Record<string, string> = { [oldSlug]: newSlug };
    for (const [fromSlug, toSlug] of Object.entries(existingRedirects)) {
      if (toSlug === oldSlug) updates[fromSlug] = newSlug;
    }
    await redis.hset(CATEGORY_REDIRECTS_KEY, updates);
  }

  return { ok: true, filesUpdated: touched.length };
}

// Removes the category and strips it from every file that had it. A file
// left with no other tag falls back to CATEGORY_FALLBACK ("Misc") rather
// than being left with an invalid primaryCategory.
export async function deleteCategory(name: string): Promise<CategoryResult> {
  if (name === CATEGORY_FALLBACK) {
    return { ok: false, error: `"${CATEGORY_FALLBACK}" can't be deleted - it's the fallback for files that lose their last category.` };
  }
  const categories = await getCategories();
  if (!categories.includes(name)) return { ok: false, error: "That category no longer exists." };

  const redis = requireRedis();
  await redis.lrem(CATEGORIES_KEY, 0, name);

  const entries = await getEntries();
  const touched = entries.filter((e) => e.tags.includes(name) || e.primaryCategory === name);
  for (const entry of touched) {
    const remaining = entry.tags.filter((t) => t !== name);
    const orphaned = remaining.length === 0;
    const tags = orphaned ? [CATEGORY_FALLBACK] : remaining;
    const primaryCategory = entry.primaryCategory === name ? (orphaned ? CATEGORY_FALLBACK : remaining[0]) : entry.primaryCategory;
    await updateEntry({ ...entry, tags, primaryCategory });
  }

  return { ok: true, filesUpdated: touched.length };
}

// Fixed-window counter, used to throttle the public submit endpoint and
// admin login attempts. Fails open if Redis is down so the site keeps working.
export async function hitRateLimit(key: string, limit: number, windowSeconds: number): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  try {
    const rateKey = `cad:rate:${key}`;
    const count = await redis.incr(rateKey);
    if (count === 1) await redis.expire(rateKey, windowSeconds);
    return count > limit;
  } catch {
    return false;
  }
}

export const STORE_KEYS = { ENTRIES_KEY, ORDER_KEY, PENDING_KEY };
