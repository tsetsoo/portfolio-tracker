import crypto from "node:crypto";

import type Database from "better-sqlite3";

import {
  fetchFlexStatement,
  flexCredentialsFromEnv,
  IBKR_FLEX_ID_PREFIX,
  parseFlexOpenPositions,
  type FlexCredentials,
  type FlexFetchOptions,
} from "@/lib/ibkr/flex";
import { fifoFxFromDb } from "@/lib/import/fifo-fx";
import { classifyImportNote } from "@/lib/import/notes";
import type { LotRow } from "@/lib/import/fifo-net";
import {
  createRevolutXClient,
  revolutXCredentialsFromEnv,
  type RevolutXClient,
} from "@/lib/revolutx/api";
import {
  compareWithBalances,
  lotsFromRevolutXTransactions,
} from "@/lib/revolutx/from-api";
import {
  applyReconcile,
  planReconcile,
  type ReconcilePlan,
  type SyncSource,
} from "@/lib/sync/reconcile";

export type SyncSourceKey = "ibkr" | "revolutx";

export const SYNC_SOURCES: Record<SyncSourceKey, SyncSource & { label: string }> = {
  ibkr: {
    broker: "ibkr",
    holdingType: "equity",
    idPrefix: IBKR_FLEX_ID_PREFIX,
    ownsAnyTradeId: true,
    label: "Interactive Brokers",
  },
  revolutx: { broker: "revolutx", holdingType: "crypto", idPrefix: "revolutx:", label: "Revolut X" },
};

export type SyncSummary = {
  inserted: number;
  updated: number;
  removed: number;
  unchanged: number;
  /** What a dry run would change, by symbol. */
  changes?: Array<{ action: "insert" | "update" | "remove"; symbol: string; quantity: number }>;
  warnings: string[];
};

export type SyncRun = {
  id: string;
  source: SyncSourceKey;
  startedAt: string;
  finishedAt: string | null;
  ok: boolean;
  dryRun: boolean;
  summary: SyncSummary | null;
  error: string | null;
};

export type SyncDeps = {
  env?: Record<string, string | undefined>;
  revolutXClient?: RevolutXClient;
  flex?: FlexFetchOptions;
  now?: () => Date;
};

/** Revolut X history starts here unless REVOLUTX_HISTORY_START says otherwise. */
const DEFAULT_REVOLUTX_START = "2021-01-01";

export function syncConfigured(
  source: SyncSourceKey,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (source === "ibkr") return Boolean(env.IBKR_FLEX_TOKEN?.trim() && env.IBKR_FLEX_QUERY_ID?.trim());
  return Boolean(env.REVOLUTX_API_KEY?.trim() && env.REVOLUTX_PRIVATE_KEY_PATH?.trim());
}

async function fetchRows(
  db: Database.Database,
  source: SyncSourceKey,
  deps: SyncDeps,
): Promise<{ rows: LotRow[]; warnings: string[]; keepSymbols: string[] }> {
  const env = deps.env ?? process.env;

  if (source === "ibkr") {
    const credentials: FlexCredentials | null = flexCredentialsFromEnv(env);
    if (!credentials) throw new Error("Set IBKR_FLEX_TOKEN and IBKR_FLEX_QUERY_ID");
    const xml = await fetchFlexStatement(credentials, deps.flex);
    const parsed = parseFlexOpenPositions(xml);
    if (parsed.fatal) throw new Error(parsed.fatal);
    return {
      rows: parsed.rows,
      warnings: warningsOf(parsed.errors),
      keepSymbols: parsed.skippedSymbols,
    };
  }

  const client =
    deps.revolutXClient ??
    (() => {
      const credentials = revolutXCredentialsFromEnv(env);
      if (!credentials) throw new Error("Set REVOLUTX_API_KEY and REVOLUTX_PRIVATE_KEY_PATH");
      return createRevolutXClient(credentials);
    })();
  const since = Date.parse(env.REVOLUTX_HISTORY_START?.trim() || DEFAULT_REVOLUTX_START);
  if (!Number.isFinite(since)) throw new Error("REVOLUTX_HISTORY_START is not a date");

  const balances = await client.balances();
  const transactions = await client.transactionsSince(since);
  const parsed = lotsFromRevolutXTransactions(transactions, { fx: fifoFxFromDb(db) });
  const mismatches = compareWithBalances(parsed.rows, balances);
  if (mismatches.length > 0) {
    // Replacing stored lots with a history that does not add up would put
    // the holdings off: keep what is stored and say why.
    throw new Error(
      `Revolut X history does not match its balances (${mismatches
        .map((m) => `${m.symbol}: lots ${m.lots}, balance ${m.balance}`)
        .join("; ")}); nothing changed`,
    );
  }
  return { rows: parsed.rows, warnings: warningsOf(parsed.errors), keepSymbols: [] };
}

/** Notes worth a look: FIFO bookkeeping ("Applied sell …") is left out. */
function warningsOf(errors: Array<{ message: string }>): string[] {
  return errors
    .map((e) => e.message)
    .filter((message) => {
      const kind = classifyImportNote(message);
      return kind !== "netted" && kind !== "closed";
    });
}

function describeChanges(plan: ReconcilePlan): SyncSummary["changes"] {
  return [
    ...plan.insert.map((r) => ({ action: "insert" as const, symbol: r.symbol, quantity: r.quantity })),
    ...plan.update.map((r) => ({ action: "update" as const, symbol: r.symbol, quantity: r.quantity })),
    ...plan.remove.map((r) => ({ action: "remove" as const, symbol: r.symbol, quantity: r.quantity })),
  ];
}

/** Longer than a full Revolut X history fetch; frees a lock a crash left. */
const LEASE_MS = 30 * 60_000;

/** Claims the source's lease; returns its token, or null while another holds it. */
function acquireSyncLock(db: Database.Database, source: SyncSourceKey, now: Date): string | null {
  const nowIso = now.toISOString();
  const until = new Date(now.getTime() + LEASE_MS).toISOString();
  const claim = db.transaction(() => {
    const row = db
      .prepare("SELECT locked_until FROM sync_lock WHERE source = ?")
      .get(source) as { locked_until: string | null } | undefined;
    if (row?.locked_until && row.locked_until > nowIso) return null;
    db.prepare(
      `INSERT INTO sync_lock (source, locked_until) VALUES (?, ?)
       ON CONFLICT (source) DO UPDATE SET locked_until = excluded.locked_until`,
    ).run(source, until);
    return until;
  });
  return claim.immediate();
}

function releaseSyncLock(db: Database.Database, source: SyncSourceKey, token: string): void {
  db.prepare("UPDATE sync_lock SET locked_until = NULL WHERE source = ? AND locked_until = ?").run(
    source,
    token,
  );
}

/**
 * Fetches a broker's current positions and reconciles its lots with them.
 * With dryRun, nothing in the portfolio changes: the run only records what
 * would. A failure leaves the stored lots exactly as they were.
 */
export async function runSync(
  db: Database.Database,
  source: SyncSourceKey,
  options: { dryRun?: boolean } & SyncDeps = {},
): Promise<SyncRun> {
  const now = options.now ?? (() => new Date());
  const dryRun = Boolean(options.dryRun);
  const run: SyncRun = {
    id: crypto.randomUUID(),
    source,
    startedAt: now().toISOString(),
    finishedAt: null,
    ok: false,
    dryRun,
    summary: null,
    error: null,
  };

  const lock = acquireSyncLock(db, source, now());
  if (!lock) {
    // Not recorded: the run in progress will record itself.
    return { ...run, finishedAt: run.startedAt, error: "A sync for this source is already running" };
  }
  try {
    const { rows, warnings, keepSymbols } = await fetchRows(db, source, options);
    const config = SYNC_SOURCES[source];
    // Plan and apply against the same state: a CSV import between the two
    // would otherwise be undone by a stale plan.
    const plan = planReconcile(db, config, rows, keepSymbols);
    if (dryRun) {
      run.summary = {
        inserted: plan.insert.length,
        updated: plan.update.length,
        removed: plan.remove.length,
        unchanged: plan.unchanged,
        changes: describeChanges(plan),
        warnings,
      };
    } else {
      const result = applyReconcile(db, config, plan, { notes: warnings, now: now() });
      run.summary = { ...result, warnings };
    }
    run.ok = true;
  } catch (error) {
    run.error = error instanceof Error ? error.message : String(error);
  } finally {
    releaseSyncLock(db, source, lock);
    run.finishedAt = now().toISOString();
    db.prepare(
      `INSERT INTO sync_runs (id, source, started_at, finished_at, ok, dry_run, summary_json, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      run.id,
      run.source,
      run.startedAt,
      run.finishedAt,
      run.ok ? 1 : 0,
      run.dryRun ? 1 : 0,
      JSON.stringify(run.summary ?? {}),
      run.error,
    );
  }
  return run;
}

type SyncRunRow = {
  id: string;
  source: SyncSourceKey;
  started_at: string;
  finished_at: string | null;
  ok: number;
  dry_run: number;
  summary_json: string;
  error: string | null;
};

function fromRow(row: SyncRunRow): SyncRun {
  let summary: SyncSummary | null = null;
  try {
    const parsed = JSON.parse(row.summary_json) as SyncSummary;
    summary = row.ok ? parsed : null;
  } catch {
    summary = null;
  }
  return {
    id: row.id,
    source: row.source,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    ok: row.ok === 1,
    dryRun: row.dry_run === 1,
    summary,
    error: row.error,
  };
}

export function lastSyncRun(db: Database.Database, source: SyncSourceKey): SyncRun | null {
  const row = db
    .prepare("SELECT * FROM sync_runs WHERE source = ? ORDER BY started_at DESC LIMIT 1")
    .get(source) as SyncRunRow | undefined;
  return row ? fromRow(row) : null;
}

/** The last real (not dry) run that finished well; the scheduler keys off it. */
export function lastSuccessfulSync(db: Database.Database, source: SyncSourceKey): SyncRun | null {
  const row = db
    .prepare(
      `SELECT * FROM sync_runs WHERE source = ? AND ok = 1 AND dry_run = 0
       ORDER BY started_at DESC LIMIT 1`,
    )
    .get(source) as SyncRunRow | undefined;
  return row ? fromRow(row) : null;
}
