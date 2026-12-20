"use server";

import { revalidatePath } from "next/cache";

import { getDb } from "@/lib/db/client";
import { runSync, type SyncRun, type SyncSourceKey } from "@/lib/sync/run";

export type SyncSourceStatus = {
  source: SyncSourceKey;
  configured: boolean;
  lastRun: SyncRun | null;
};

const SOURCES: SyncSourceKey[] = ["ibkr", "revolutx"];

function assertSource(source: string): asserts source is SyncSourceKey {
  if (!SOURCES.includes(source as SyncSourceKey)) {
    throw new Error(`Unknown sync source: ${source}`);
  }
}

/** Sync one broker now; with dryRun, only report what would change. */
export async function runSyncAction(
  source: string,
  dryRun: boolean,
): Promise<SyncRun> {
  assertSource(source);
  const run = await runSync(getDb(), source, { dryRun });
  if (run.ok && !dryRun) {
    revalidatePath("/");
    revalidatePath("/holdings");
    revalidatePath("/import");
  }
  return run;
}
