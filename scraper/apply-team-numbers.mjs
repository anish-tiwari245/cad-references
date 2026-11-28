// Applies the guesses from team-number-guesses.json to Redis, for rows whose
// confidence is in the given set. Only ever sets the teamNumber field on an
// existing entry - nothing else about the entry is touched, and entries
// with no guess (confidence "") are always left alone.
//
// Usage:
//   node scraper/apply-team-numbers.mjs high medium
//   node scraper/apply-team-numbers.mjs high medium low

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Redis } from "@upstash/redis";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const GUESSES_PATH = path.join(ROOT, "team-number-guesses.json");

try {
  process.loadEnvFile(path.join(ROOT, ".env.local"));
} catch {
  // rely on real environment variables
}

const redis = new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });

const wanted = new Set(process.argv.slice(2));
if (wanted.size === 0) {
  console.error("Usage: node scraper/apply-team-numbers.mjs <high|medium|low> [...]");
  process.exit(1);
}

async function main() {
  const guesses = JSON.parse(await readFile(GUESSES_PATH, "utf-8"));
  const toApply = guesses.filter((g) => g.guess != null && wanted.has(g.confidence));
  console.log(`Applying ${toApply.length} guesses (confidence: ${[...wanted].join(", ")})...`);

  let applied = 0;
  let skippedMissing = 0;
  let skippedAlreadySet = 0;
  for (const g of toApply) {
    const entry = await redis.hget("cad:entries", g.id);
    if (!entry) {
      skippedMissing++;
      continue;
    }
    if (entry.teamNumber != null) {
      skippedAlreadySet++;
      continue;
    }
    await redis.hset("cad:entries", { [g.id]: { ...entry, teamNumber: g.guess } });
    applied++;
  }

  console.log(`Done. Applied ${applied}, skipped ${skippedMissing} (entry missing), skipped ${skippedAlreadySet} (already had a number).`);
}

main();
