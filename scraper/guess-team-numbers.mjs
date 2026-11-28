// Report-only: guesses a team number for every CAD entry that doesn't have
// one yet, so the admin can review/correct a CSV instead of typing all 267 by
// hand. Changes nothing - it only writes team-number-guesses.csv and
// team-number-guesses.json (the json is what apply-team-numbers.mjs reads
// back in after approval; the csv is for a human to read).
//
// Usage:
//   node scraper/guess-team-numbers.mjs
//
// Method, per entry:
//   1. Collect candidate numbers (1-5 digits, no leading zero) from the
//      title/assembly name text, and - for Onshape links - from the
//      document's own name, description, and owner name (fetched live via
//      the Onshape API, cached in scraper/.cache/onshape.json so a re-run is
//      free for documents already looked up).
//   2. Confirm every candidate number against FTCScout (GraphQL, batched
//      with aliases) to find its real team name, if any.
//   3. Confidence:
//        high   - the number exists on FTCScout AND its real team name is
//                 echoed somewhere in our text (title/Onshape name/owner/
//                 description), OR the same number was found independently
//                 in two different source categories (e.g. both the title
//                 and the Onshape owner name).
//        medium - the number exists on FTCScout but nothing we have confirms
//                 the name (a single, unconfirmed source).
//        low    - the number does not exist on FTCScout, or conflicts with a
//                 stronger candidate.
//        none   - no plausible candidate number found anywhere.
//   Non-Onshape links (Fusion 360, GrabCAD, Google Drive, Other) only get
//   title-text candidates - left for manual entry if nothing is found there.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Redis } from "@upstash/redis";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const CACHE_PATH = path.join(__dirname, ".cache", "onshape.json");
const OUT_CSV = path.join(ROOT, "team-number-guesses.csv");
const OUT_JSON = path.join(ROOT, "team-number-guesses.json");

const API = "https://cad.onshape.com/api/v10";
const FTCSCOUT_URL = "https://api.ftcscout.org/graphql";
const DELAY_MS = 350;
const MAX_RETRIES = 5;
const FTCSCOUT_BATCH = 40;

try {
  process.loadEnvFile(path.join(ROOT, ".env.local"));
} catch {
  // rely on real environment variables
}
const ACCESS = process.env.ONSHAPE_ACCESS_KEY;
const SECRET = process.env.ONSHAPE_SECRET_KEY;
const HAS_KEYS = Boolean(ACCESS && SECRET);
const AUTH_HEADER = HAS_KEYS ? `Basic ${Buffer.from(`${ACCESS}:${SECRET}`).toString("base64")}` : null;

const redis = new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseOnshapeUrl(url) {
  const m = url?.match(/cad\.onshape\.com\/documents\/([0-9a-f]+)\/([wvm])\/([0-9a-f]+)(?:\/e\/([0-9a-f]+))?/i);
  return m ? { did: m[1], wvm: m[2], wvmId: m[3], eid: m[4] ?? null } : null;
}

async function apiGet(pathAndQuery) {
  let attempt = 0;
  while (true) {
    await sleep(DELAY_MS);
    let res;
    try {
      res = await fetch(`${API}${pathAndQuery}`, {
        headers: { Accept: "application/json", ...(AUTH_HEADER ? { Authorization: AUTH_HEADER } : {}) },
      });
    } catch (err) {
      if (++attempt > MAX_RETRIES) return { status: "network-error", error: err.message };
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.ok) return { status: "ok", json: await res.json() };
    if (res.status === 429 || res.status >= 500) {
      if (++attempt > MAX_RETRIES) return { status: `http-${res.status}` };
      const retryAfter = Number(res.headers.get("retry-after"));
      const wait = retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt;
      console.warn(`    ${res.status} from Onshape, waiting ${Math.round(wait / 1000)}s`);
      await sleep(wait);
      continue;
    }
    return { status: `http-${res.status}` };
  }
}

let cache = { elements: {}, assemblies: {}, documents: {} };
async function loadCache() {
  try {
    const loaded = JSON.parse(await readFile(CACHE_PATH, "utf-8"));
    cache = { elements: {}, assemblies: {}, documents: {}, ...loaded };
  } catch {
    // first run
  }
}
async function saveCache() {
  await mkdir(path.dirname(CACHE_PATH), { recursive: true });
  await writeFile(CACHE_PATH, JSON.stringify(cache), "utf-8");
}

const PERMANENT_FAIL = new Set(["http-401", "http-403", "http-404"]);
const isCached = (entry) => entry && (entry.status === "ok" || PERMANENT_FAIL.has(entry.status));

// Document-level name/description/owner - a single cheap call, independent
// of the assembly-tree lookups the tag audit already caches.
async function getDocumentInfo(ref) {
  const key = ref.did;
  if (isCached(cache.documents[key])) return cache.documents[key];
  const res = await apiGet(`/documents/${ref.did}`);
  const entry =
    res.status === "ok"
      ? { status: "ok", name: res.json.name ?? "", description: res.json.description ?? "", owner: res.json.owner?.name ?? "" }
      : { status: res.status };
  if (entry.status === "ok" || PERMANENT_FAIL.has(entry.status)) {
    cache.documents[key] = entry;
    await saveCache();
  }
  return entry;
}

// 1-5 digits, no leading zero, not glued to a letter (so "V1"/"S4" don't
// match - \b doesn't break between a letter and a digit), and not a bare
// year-looking 4-digit number (season references, not team numbers).
const NUMBER_RE = /\b([1-9]\d{0,4})\b/g;
function candidatesFrom(text) {
  if (!text) return [];
  const out = [];
  for (const m of text.matchAll(NUMBER_RE)) {
    const n = Number(m[1]);
    if (m[1].length === 4 && n >= 1990 && n <= 2099) continue; // season year, not a team number
    out.push(n);
  }
  return out;
}

function normalize(text) {
  return (text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Does the FTCScout team name show up, as a whole word or two, anywhere in
// our own text? Loose on purpose (CAD titles/owners are informal), but
// requires a real token match, not just any substring.
function nameMatches(teamName, text) {
  const normName = normalize(teamName);
  const normText = normalize(text);
  if (!normName || !normText) return false;
  if (normText.includes(normName)) return true;
  const nameTokens = normName.split(" ").filter((t) => t.length >= 3);
  const textTokens = new Set(normText.split(" "));
  return nameTokens.length > 0 && nameTokens.some((t) => textTokens.has(t));
}

async function main() {
  await loadCache();

  const ids = await redis.lrange("cad:order", 0, -1);
  const byId = await redis.hmget("cad:entries", ...ids);
  const allEntries = ids.map((id) => byId[id]).filter(Boolean);
  const entries = allEntries.filter((e) => e.kind !== "resource");
  const alreadyHasNumber = entries.filter((e) => e.teamNumber != null).length;

  console.log(`${HAS_KEYS ? "Onshape API key found." : "No Onshape API key: titles only."}`);
  console.log(`${entries.length} CAD entries (${alreadyHasNumber} already have a team number).\n`);

  // Pass 1: gather raw candidates per entry, tagged by source.
  const perEntry = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const sources = []; // { source: "title"|"onshape name"|"owner"|"description", numbers: Set<number> }

    const titleNums = new Set([...candidatesFrom(entry.title), ...candidatesFrom(entry.assemblyName)]);
    if (titleNums.size > 0) sources.push({ source: "title", numbers: titleNums, text: `${entry.title} ${entry.assemblyName}` });

    const ref = entry.url ? parseOnshapeUrl(entry.url) : null;
    let onshapeUnreadable = false;
    if (ref) {
      const info = await getDocumentInfo(ref);
      if (info.status === "ok") {
        const nameNums = new Set(candidatesFrom(info.name));
        if (nameNums.size > 0) sources.push({ source: "Onshape name", numbers: nameNums, text: info.name });
        const descNums = new Set(candidatesFrom(info.description));
        if (descNums.size > 0) sources.push({ source: "description", numbers: descNums, text: info.description });
        const ownerNums = new Set(candidatesFrom(info.owner));
        if (ownerNums.size > 0) sources.push({ source: "owner", numbers: ownerNums, text: info.owner });
      } else {
        onshapeUnreadable = true;
      }
    }

    perEntry.push({ entry, sources, isOnshape: Boolean(ref), onshapeUnreadable });

    if ((i + 1) % 25 === 0 || i === entries.length - 1) console.log(`  ...gathered candidates ${i + 1}/${entries.length}`);
  }

  // Collect every distinct candidate number across the whole dataset, then
  // confirm them against FTCScout in a handful of batched GraphQL calls.
  const allNumbers = new Set();
  for (const { sources } of perEntry) for (const s of sources) for (const n of s.numbers) allNumbers.add(n);
  const numberList = [...allNumbers];
  console.log(`\n${numberList.length} distinct candidate numbers to check against FTCScout...`);

  const ftcscoutByNumber = new Map(); // number -> name string, or null if confirmed not to exist
  for (let i = 0; i < numberList.length; i += FTCSCOUT_BATCH) {
    const chunk = numberList.slice(i, i + FTCSCOUT_BATCH);
    const query = `{ ${chunk.map((n) => `t${n}: teamByNumber(number: ${n}) { number name }`).join(" ")} }`;
    let res;
    try {
      res = await fetch(FTCSCOUT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      console.warn(`  FTCScout batch failed (network): ${err.message}`);
      continue;
    }
    if (!res.ok) {
      console.warn(`  FTCScout batch failed: http-${res.status}`);
      continue;
    }
    const json = await res.json();
    for (const n of chunk) {
      const team = json.data?.[`t${n}`];
      ftcscoutByNumber.set(n, team ? team.name : null);
    }
    console.log(`  ...checked ${Math.min(i + FTCSCOUT_BATCH, numberList.length)}/${numberList.length}`);
    await sleep(150);
  }

  // Pass 2: pick the best candidate per entry and score confidence.
  const SOURCE_PRIORITY = { owner: 3, "Onshape name": 2, description: 1, title: 0 };
  const rows = [];
  for (const { entry, sources, isOnshape, onshapeUnreadable } of perEntry) {
    if (entry.teamNumber != null) continue; // already set, nothing to guess

    if (sources.length === 0) {
      rows.push({
        entry,
        guess: null,
        source: isOnshape ? (onshapeUnreadable ? "none (Onshape document unreadable)" : "none") : "none (non-Onshape link)",
        confidence: "",
        ftcscoutName: "",
        note: isOnshape ? "No digit candidates in title, assembly name, or Onshape metadata." : "Non-Onshape link - left for manual entry.",
      });
      continue;
    }

    // Build a combined text blob (everything except the current candidate's
    // own source) to check name-matching against, and track which source
    // categories each number appeared in.
    const byNumber = new Map(); // number -> { categories: Set<string>, bestPriority: number }
    for (const s of sources) {
      for (const n of s.numbers) {
        const cur = byNumber.get(n) ?? { categories: new Set(), bestPriority: -1 };
        cur.categories.add(s.source);
        cur.bestPriority = Math.max(cur.bestPriority, SOURCE_PRIORITY[s.source]);
        byNumber.set(n, cur);
      }
    }
    const allText = sources.map((s) => s.text).join(" ");

    let best = null;
    for (const [n, info] of byNumber) {
      const ftcName = ftcscoutByNumber.get(n);
      const confirmed = Boolean(ftcName);
      const matched = confirmed && nameMatches(ftcName, allText);
      const multiSource = info.categories.size >= 2;
      let confidence;
      if (confirmed && (matched || multiSource)) confidence = "high";
      else if (confirmed) confidence = "medium";
      else confidence = "low";
      const rank = confidence === "high" ? 2 : confidence === "medium" ? 1 : 0;
      const candidate = { number: n, confidence, ftcName: ftcName ?? "", categories: [...info.categories], rank, bestPriority: info.bestPriority };
      if (!best || candidate.rank > best.rank || (candidate.rank === best.rank && candidate.bestPriority > best.bestPriority)) {
        best = candidate;
      }
    }

    rows.push({
      entry,
      guess: best.number,
      source: best.categories.join(" + "),
      confidence: best.confidence,
      ftcscoutName: best.ftcName,
      note:
        best.confidence === "high"
          ? best.ftcName
            ? `FTCScout team ${best.number} "${best.ftcName}" matches our text.`
            : `Number ${best.number} found independently via ${best.categories.join(" and ")}.`
          : best.confidence === "medium"
            ? `FTCScout confirms team ${best.number} exists ("${best.ftcName}"), but nothing we have echoes that name.`
            : ftcscoutByNumber.get(best.number) === null
              ? `Team ${best.number} does not exist on FTCScout - likely a false positive (part number, date, etc.).`
              : `Could not confirm team ${best.number} on FTCScout.`,
    });
  }

  const counts = { high: 0, medium: 0, low: 0, none: 0 };
  for (const r of rows) counts[r.confidence || "none"]++;

  function csvCell(value) {
    const s = String(value ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  const csvLines = ["entry title,link,guessed number,where it came from,confidence,ftcscout team name,note"];
  for (const r of rows) {
    csvLines.push(
      [
        csvCell(r.entry.title),
        csvCell(r.entry.url ?? ""),
        csvCell(r.guess ?? ""),
        csvCell(r.source),
        csvCell(r.confidence),
        csvCell(r.ftcscoutName),
        csvCell(r.note),
      ].join(",")
    );
  }
  await writeFile(OUT_CSV, csvLines.join("\n"), "utf-8");
  await writeFile(
    OUT_JSON,
    JSON.stringify(rows.map((r) => ({ id: r.entry.id, title: r.entry.title, guess: r.guess, confidence: r.confidence })), null, 2),
    "utf-8"
  );

  console.log(`\nDone. ${rows.length} entries needed a guess (${alreadyHasNumber} already had a number).`);
  console.log(`  high:   ${counts.high}`);
  console.log(`  medium: ${counts.medium}`);
  console.log(`  low:    ${counts.low}`);
  console.log(`  none:   ${counts.none}`);
  console.log(`Wrote ${OUT_CSV}`);
  console.log(`Wrote ${OUT_JSON}`);
}

main();
