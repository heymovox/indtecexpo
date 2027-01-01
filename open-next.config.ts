import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import r2IncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache";
import { withRegionalCache } from "@opennextjs/cloudflare/overrides/incremental-cache/regional-cache";
import d1NextTagCache from "@opennextjs/cloudflare/overrides/tag-cache/d1-next-tag-cache";
import memoryQueue from "@opennextjs/cloudflare/overrides/queue/memory-queue";

/**
 * Free-plan-safe OpenNext Cloudflare overrides (no Durable Objects, no KV, no
 * paid cache purge / smart placement):
 *
 * - Incremental cache: dedicated Standard R2 buckets (`NEXT_INC_CACHE_R2_BUCKET`)
 *   wrapped in a regional Cache API cache (`long-lived` mode, default Next 16
 *   `bypassTagCacheOnCacheHit: false` preserved so tag revalidation works without
 *   a paid cache-purge API).
 * - Tag cache: D1 (`NEXT_TAG_CACHE_D1`, bound to the SAME D1 database_id as `DB`).
 *   Uses the `revalidations` table from `database/migrations/0002_monitoring_and_cache.sql`.
 * - Queue: in-memory revalidation queue, which calls back into this Worker via
 *   the `WORKER_SELF_REFERENCE` service binding (zero extra billable product).
 * - cachePurge omitted -> defaults to `"dummy"` (never calls Cloudflare zone purge API).
 */
export default defineCloudflareConfig({
  incrementalCache: withRegionalCache(r2IncrementalCache, {
    mode: "long-lived",
  }),
  tagCache: d1NextTagCache,
  queue: memoryQueue,
});
