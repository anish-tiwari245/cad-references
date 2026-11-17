// Report-only tag audit: for every live CAD file, checks whether its current
// mechanism tags match what's actually in the CAD (title/assembly name, plus
// real Onshape part names when the link is an Onshape document), and lists
// anything that looks missing or questionable. Changes nothing - it only
// writes audit-report.md and audit-report.csv for a human to review.
//
// Usage:
//   node scraper/audit-tags.mjs
//
// Reuses the same per-document cache as scraper/tag-mechanisms.mjs
// (scraper/.cache/onshape.json), so documents already looked up before are
// free; only new/uncached ones hit the Onshape API.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Redis } from "@upstash/redis";
import { MECHANISM_VOCAB, tagsFromText, normalizeName } from "./tags.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const CACHE_PATH = path.join(__dirname, ".cache", "onshape.json");
const REPORT_MD = path.join(ROOT, "audit-report.md");
const REPORT_CSV = path.join(ROOT, "audit-report.csv");

const API = "https://cad.onshape.com/api/v10";
const DELAY_MS = 350;
const MAX_RETRIES = 5;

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

// Only these tags have a real text/part-name signal (MECHANISM_VOCAB). Tags
// like Full Robot, Misc, Other, and Number Plate / Misc's broader "Misc"
// half are judgment calls made at approval time, not something a regex over
// part names can confirm or deny - so they're never suggested add/remove here.
const DETECTABLE = new Set(MECHANISM_VOCAB.map((v) => v.tag));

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

let cache = { elements: {}, assemblies: {} };
async function loadCache() {
  try {
    cache = JSON.parse(await readFile(CACHE_PATH, "utf-8"));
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

async function resolveElementId(ref) {
  if (ref.eid) return ref.eid;
  const res = await apiGet(`/documents/d/${ref.did}/elements`);
  if (res.status !== "ok") return null;
  const found = res.json.find((e) => e.elementType === "ASSEMBLY");
  return found?.id ?? null;
}

async function getElementNames(ref) {
  const key = `${ref.did}/${ref.wvm}/${ref.wvmId}`;
  if (isCached(cache.elements[key])) return cache.elements[key];
  const res = await apiGet(`/documents/d/${ref.did}/${ref.wvm}/${ref.wvmId}/elements`);
  const entry = res.status === "ok" ? { status: "ok", names: res.json.map((e) => e.name).filter(Boolean) } : { status: res.status };
  if (entry.status === "ok" || PERMANENT_FAIL.has(entry.status)) {
    cache.elements[key] = entry;
    await saveCache();
  }
  return entry;
}

async function getAssemblyNames(ref, eid) {
  if (!HAS_KEYS || !eid) return { status: "no-key" };
  const key = `${ref.did}/${ref.wvm}/${ref.wvmId}/${eid}`;
  if (isCached(cache.assemblies[key])) return cache.assemblies[key];
  const q = "?includeMateFeatures=false&includeNonSolids=false&includeMateConnectors=false&excludeSuppressed=true";
  const res = await apiGet(`/assemblies/d/${ref.did}/${ref.wvm}/${ref.wvmId}/e/${eid}${q}`);
  let entry;
  if (res.status === "ok") {
    const names = new Set();
    for (const inst of res.json.rootAssembly?.instances ?? []) if (inst.name) names.add(inst.name);
    for (const sub of res.json.subAssemblies ?? []) for (const inst of sub.instances ?? []) if (inst.name) names.add(inst.name);
    entry = { status: "ok", names: [...names] };
  } else {
    entry = { status: res.status };
  }
  if (entry.status === "ok" || PERMANENT_FAIL.has(entry.status)) {
    cache.assemblies[key] = entry;
    await saveCache();
  }
  return entry;
}

// Returns { source, status, detected: string[], evidence } for one entry.
async function detectForEntry(entry) {
  const ref = entry.url ? parseOnshapeUrl(entry.url) : null;

  if (!ref) {
    // Not an Onshape link (Fusion 360, GrabCAD, Google Drive, Other): only
    // the title and assembly name are available, so this is lower confidence.
    const text = `${entry.title} ${entry.assemblyName}`;
    const detected = tagsFromText(text);
    return { source: "title-only", status: "ok", detected, evidence: {} };
  }

  const elements = await getElementNames(ref);
  const eid = ref.eid ?? (await resolveElementId(ref));
  const assembly = await getAssemblyNames(ref, eid);
  const treeOk = assembly.status === "ok";
  const names = treeOk ? assembly.names : (elements.names ?? []);

  if (!treeOk && elements.status !== "ok") {
    // Couldn't read anything from Onshape at all; fall back to title text
    // but flag it so the report shows this one wasn't really checked.
    const text = `${entry.title} ${entry.assemblyName}`;
    return { source: "unreadable-fallback-title", status: elements.status, detected: tagsFromText(text), evidence: {} };
  }

  const evidence = {};
  const detected = [];
  for (const { tag, re } of MECHANISM_VOCAB) {
    const hits = names.filter((n) => re.test(normalizeName(n)));
    if (hits.length > 0) {
      detected.push(tag);
      evidence[tag] = hits.slice(0, 5);
    }
  }
  return { source: treeOk ? "assembly-tree" : "document-elements", status: "ok", detected, evidence };
}

function csvCell(value) {
  const s = String(value ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function main() {
  await loadCache();

  const ids = await redis.lrange("cad:order", 0, -1);
  const byId = await redis.hmget("cad:entries", ...ids);
  const allEntries = ids.map((id) => byId[id]).filter(Boolean);
  const entries = allEntries.filter((e) => e.kind !== "resource");

  console.log(`${HAS_KEYS ? "Onshape API key found: using assembly trees + element lists." : "No Onshape API key: public element lists only."}`);
  console.log(`Auditing ${entries.length} CAD files...\n`);

  const rows = [];
  const unchecked = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    let result;
    try {
      result = await detectForEntry(entry);
    } catch (err) {
      unchecked.push(`${entry.title} (${entry.id}) - ${err.message}`);
      continue;
    }

    const currentDetectable = entry.tags.filter((t) => DETECTABLE.has(t));
    const toAdd = result.detected.filter((t) => !entry.tags.includes(t));
    const toRemove = currentDetectable.filter((t) => !result.detected.includes(t));

    let confidence;
    let reason;
    if (result.source === "unreadable-fallback-title") {
      confidence = "low";
      reason = `Onshape document unreadable (${result.status}); fell back to title/assembly name text only. Check the thumbnail manually.`;
      unchecked.push(`${entry.title} (${entry.id}) - Onshape document unreadable: ${result.status}`);
    } else if (result.source === "title-only") {
      confidence = toAdd.length || toRemove.length ? "low" : "medium";
      reason = "Non-Onshape link (no part-name API access); based on title and assembly name text only.";
    } else if (result.source === "assembly-tree") {
      confidence = toAdd.length === 0 && toRemove.length === 0 ? "high" : toAdd.length > 0 ? "high" : "medium";
      reason =
        toAdd.length > 0
          ? `Found "${toAdd.join('", "')}" evidence in the real assembly tree that isn't tagged.`
          : toRemove.length > 0
            ? `No part-name evidence for "${toRemove.join('", "')}" in the assembly tree; verify before removing (text may just use different words).`
            : "Assembly tree evidence matches current tags.";
    } else {
      confidence = toAdd.length === 0 && toRemove.length === 0 ? "medium" : "medium";
      reason =
        toAdd.length > 0
          ? `Found "${toAdd.join('", "')}" evidence in the document's part/tab names (assembly tree unavailable) that isn't tagged.`
          : toRemove.length > 0
            ? `No part-name evidence for "${toRemove.join('", "')}" among document tabs (assembly tree unavailable); verify before removing.`
            : "Document element names match current tags (assembly tree unavailable).";
    }

    rows.push({
      id: entry.id,
      title: entry.title,
      url: entry.url,
      currentTags: entry.tags,
      toAdd,
      toRemove,
      confidence,
      reason,
      source: result.source,
    });

    if ((i + 1) % 25 === 0 || i === entries.length - 1) {
      console.log(`  ...${i + 1}/${entries.length} (${unchecked.length} unreadable so far)`);
    }
  }

  const flagged = rows.filter((r) => r.toAdd.length > 0 || r.toRemove.length > 0);

  const mdLines = [];
  mdLines.push("# CAD tag audit");
  mdLines.push("");
  mdLines.push(`Generated ${new Date().toISOString()}. ${entries.length} CAD files checked, ${flagged.length} flagged with a suggestion.`);
  mdLines.push("");
  mdLines.push(
    "Method: for Onshape links, the real assembly tree (or document tab names if the tree can't be read) is matched against the same mechanism vocabulary the auto-tagger uses. For non-Onshape links (Fusion 360, GrabCAD, Google Drive, Other), only the title and assembly name are available, so those are lower confidence. \"Full Robot\", \"Misc\", \"Other\", and \"Number Plate / Misc\" are never suggested - they're judgment calls, not something part names can confirm. A suggested removal means no text/part-name evidence was found, not certainty the tag is wrong - the CAD may just use different wording; low-confidence removals should be visually checked against the thumbnail before acting on them."
  );
  mdLines.push("");
  mdLines.push("No tags have been changed. This is a report only.");
  mdLines.push("");
  mdLines.push("## Flagged files");
  mdLines.push("");
  mdLines.push("| File | Current tags | Suggest add | Suggest remove | Confidence | Reason |");
  mdLines.push("|---|---|---|---|---|---|");
  for (const r of flagged) {
    mdLines.push(
      `| [${r.title}](${r.url ?? ""}) | ${r.currentTags.join(", ")} | ${r.toAdd.join(", ") || "-"} | ${r.toRemove.join(", ") || "-"} | ${r.confidence} | ${r.reason} |`
    );
  }
  mdLines.push("");
  mdLines.push(`## Files that couldn't be fully checked (${unchecked.length})`);
  mdLines.push("");
  if (unchecked.length === 0) {
    mdLines.push("None - every file was readable via the Onshape API or had a usable title.");
  } else {
    for (const u of unchecked) mdLines.push(`- ${u}`);
  }
  mdLines.push("");
  await writeFile(REPORT_MD, mdLines.join("\n"), "utf-8");

  const csvLines = ["file name,current tags,suggest add,suggest remove,confidence,reason"];
  for (const r of rows) {
    csvLines.push(
      [
        csvCell(r.title),
        csvCell(r.currentTags.join("; ")),
        csvCell(r.toAdd.join("; ")),
        csvCell(r.toRemove.join("; ")),
        csvCell(r.confidence),
        csvCell(r.reason),
      ].join(",")
    );
  }
  await writeFile(REPORT_CSV, csvLines.join("\n"), "utf-8");

  console.log(`\nDone. ${flagged.length}/${entries.length} files flagged, ${unchecked.length} unreadable.`);
  console.log(`Wrote ${REPORT_MD}`);
  console.log(`Wrote ${REPORT_CSV}`);
}

main();
