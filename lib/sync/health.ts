import type Database from "better-sqlite3";

import {
  SYNC_SOURCES,
  syncConfigured,
  type SyncSourceKey,
} from "@/lib/sync/run";

/**
 * What the overview should warn about: a configured broker whose latest
 * sync failed, or that has not synced successfully for longer than a day
 * and a half (the scheduler is down, or the sync keeps failing before it
 * can record anything). Dry runs from Preview do not count either way.
 */
export type SyncProblem = {
  source: SyncSourceKey;
  label: string;
  kind: "failed" | "stale";
  /** The failed run's error, for kind "failed". */
  error: string | null;
  /** When the last real sync succeeded; null if it never has. */
  lastSuccessAt: string | null;
  /** When the failed run started, for kind "failed". */
  failedAt: string | null;
};

const STALE_AFTER_MS = 36 * 60 * 60_000;

type RunRow = { started_at: string; ok: number; error: string | null };

export function syncProblems(
  db: Database.Database,
  options: { env?: Record<string, string | undefined>; now?: Date } = {},
): SyncProblem[] {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const problems: SyncProblem[] = [];

  for (const source of Object.keys(SYNC_SOURCES) as SyncSourceKey[]) {
    if (!syncConfigured(source, env)) continue;

    const last = db
      .prepare(
        `SELECT started_at, ok, error FROM sync_runs
         WHERE source = ? AND dry_run = 0
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get(source) as RunRow | undefined;
    const success = db
      .prepare(
        `SELECT started_at FROM sync_runs
         WHERE source = ? AND dry_run = 0 AND ok = 1
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get(source) as { started_at: string } | undefined;
    const lastSuccessAt = success?.started_at ?? null;
    const label = SYNC_SOURCES[source].label;

    if (last && last.ok === 0) {
      problems.push({
        source,
        label,
        kind: "failed",
        error: last.error,
        lastSuccessAt,
        failedAt: last.started_at,
      });
      continue;
    }
    // Never synced at all is not a problem yet: the first daily run, or a
    // Sync now click, has not happened.
    if (!last) continue;
    if (!lastSuccessAt || now.getTime() - Date.parse(lastSuccessAt) > STALE_AFTER_MS) {
      problems.push({ source, label, kind: "stale", error: null, lastSuccessAt, failedAt: null });
    }
  }
  return problems;
}
