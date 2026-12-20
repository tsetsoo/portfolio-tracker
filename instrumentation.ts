/**
 * Next runs this once per server process. The edge runtime has no SQLite, so
 * only the Node runtime starts the alert and broker sync schedulers.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { startAlertScheduler } = await import("@/lib/alerts/scheduler");
  startAlertScheduler();
  const { startSyncScheduler } = await import("@/lib/sync/scheduler");
  startSyncScheduler();
}
