import "server-only";

import type Database from "better-sqlite3";

import { getDb } from "@/lib/db/client";
import {
  lastSuccessfulSync,
  runSync,
  syncConfigured,
  type SyncSourceKey,
} from "@/lib/sync/run";

/** How often the scheduler looks at whether a sync is due. */
const CHECK_EVERY_MS = 15 * 60_000;
/** After a failed sync, wait this long before trying again. */
const RETRY_AFTER_MS = 60 * 60_000;
const FIRST_CHECK_DELAY_MS = 60_000;

let started = false;

export function syncSchedulerEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.SYNC_ENABLED === "1") return true;
  if (env.SYNC_ENABLED === "0") return false;
  return env.NODE_ENV === "production";
}

/** Local hour (0–23) the daily sync runs at; SYNC_HOUR, default 6. */
export function syncHour(env: Record<string, string | undefined> = process.env): number {
  const hour = Math.trunc(Number(env.SYNC_HOUR));
  return Number.isFinite(hour) && hour >= 0 && hour <= 23 ? hour : 6;
}

function lastAttempt(db: Database.Database, source: SyncSourceKey): string | null {
  const row = db
    .prepare(
      `SELECT started_at FROM sync_runs WHERE source = ? AND dry_run = 0
       ORDER BY started_at DESC LIMIT 1`,
    )
    .get(source) as { started_at: string } | undefined;
  return row?.started_at ?? null;
}

/**
 * Due once a day: when today's sync hour has passed and no sync has
 * succeeded since. A failed attempt is retried an hour later.
 */
export function syncDue(
  db: Database.Database,
  source: SyncSourceKey,
  now: Date,
  hour: number,
): boolean {
  const mark = new Date(now);
  mark.setHours(hour, 0, 0, 0);
  if (now < mark) return false;

  const success = lastSuccessfulSync(db, source);
  if (success && new Date(success.startedAt) >= mark) return false;

  const attempt = lastAttempt(db, source);
  if (attempt && now.getTime() - new Date(attempt).getTime() < RETRY_AFTER_MS) {
    return false;
  }
  return true;
}

async function check(): Promise<void> {
  const db = getDb();
  for (const source of ["ibkr", "revolutx"] as const) {
    if (!syncConfigured(source) || !syncDue(db, source, new Date(), syncHour())) continue;
    try {
      const run = await runSync(db, source);
      if (run.ok) {
        const s = run.summary!;
        console.log(
          `[sync] ${source}: +${s.inserted} ~${s.updated} -${s.removed} (=${s.unchanged})`,
        );
      } else {
        console.error(`[sync] ${source} failed: ${run.error}`);
      }
    } catch (error) {
      console.error(`[sync] ${source} failed`, error);
    }
  }
}

/** Idempotent: a hot reload cannot stack timers. */
export function startSyncScheduler(): void {
  if (started || !syncSchedulerEnabled()) return;
  started = true;
  console.log(`[sync] scheduler on, daily after ${syncHour()}:00`);
  setTimeout(() => {
    void check();
    setInterval(() => void check(), CHECK_EVERY_MS).unref?.();
  }, FIRST_CHECK_DELAY_MS).unref?.();
}
