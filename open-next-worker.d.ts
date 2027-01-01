/**
 * Ambient type for the OpenNext-generated Worker bundle at `.open-next/worker.js`
 * (created by `npm run build:cf` and gitignored; absent on fresh checkouts and on
 * Vercel/Neon builds). `worker.ts` statically imports it so Wrangler bundles the
 * OpenNext fetch handler behind our custom `scheduled` cron entry.
 */
declare module "*.open-next/worker.js" {
  const openNextWorker: {
    fetch(
      request: Request,
      env: Record<string, unknown>,
      ctx: {
        waitUntil(promise: Promise<unknown>): void;
        passThroughOnException?(): void;
      },
    ): Promise<Response>;
  };
  export default openNextWorker;
}
