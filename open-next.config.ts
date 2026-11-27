import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// No incremental cache override: every route here is force-dynamic (Redis is
// the live source of truth), so there's nothing for ISR/R2 caching to do.
export default defineCloudflareConfig();
