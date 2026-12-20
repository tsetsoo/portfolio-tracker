import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { migrate } from "@/lib/db/migrate";
import { addLot, createHolding } from "@/lib/holdings-repo";
import { createImportBatch, listImportBatches } from "@/lib/import/batches";
import type { RevolutXClient, RevolutXTransaction } from "@/lib/revolutx/api";
import { applyReconcile, planReconcile } from "@/lib/sync/reconcile";
import { lastSyncRun, runSync, SYNC_SOURCES } from "@/lib/sync/run";
import { syncDue } from "@/lib/sync/scheduler";

type LotView = { symbol: string; quantity: number; external_trade_id: string | null };

function lots(db: Database.Database): LotView[] {
  return db
    .prepare(
      `SELECT UPPER(h.symbol) AS symbol, l.quantity, l.external_trade_id
       FROM lots l JOIN holdings h ON h.id = l.holding_id
       ORDER BY h.symbol, l.external_trade_id`,
    )
    .all() as LotView[];
}

function row(symbol: string, quantity: number, id: string, cost = 100) {
  return {
    symbol,
    quantity,
    costPerUnit: cost,
    costCurrency: "USD",
    purchasedAt: "2026-01-02",
    fees: 0,
    externalTradeId: id,
  };
}

describe("broker sync", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });

  afterEach(() => db.close());

  function seedCsvIbkr() {
    const batch = createImportBatch(db, { name: "IBKR CSV", broker: "ibkr" });
    const aapl = createHolding(db, { type: "equity", symbol: "AAPL", name: "AAPL", quoteCurrency: "USD" });
    addLot(db, aapl.id, { quantity: 5, costPerUnit: 150, costCurrency: "USD", purchasedAt: "2026-01-02", importBatchId: batch.id });
    const tsla = createHolding(db, { type: "equity", symbol: "TSLA", name: "TSLA", quoteCurrency: "USD" });
    addLot(db, tsla.id, { quantity: 2, costPerUnit: 300, costCurrency: "USD", purchasedAt: "2026-01-03", importBatchId: batch.id });
    // Entered by hand: no batch, no id.
    const msft = createHolding(db, { type: "equity", symbol: "MSFT", name: "MSFT", quoteCurrency: "USD" });
    addLot(db, msft.id, { quantity: 1, costPerUnit: 400, costCurrency: "USD", purchasedAt: "2026-01-04" });
  }

  it("replaces a broker's CSV lots with its open positions and leaves manual lots", () => {
    seedCsvIbkr();
    const source = SYNC_SOURCES.ibkr;
    const plan = planReconcile(db, source, [row("AAPL", 5, "ibkr:lot:a", 150)]);
    expect([plan.insert.length, plan.update.length, plan.remove.length]).toEqual([1, 0, 2]);

    const result = applyReconcile(db, source, plan);
    expect(result).toMatchObject({ inserted: 1, removed: 2 });
    expect(lots(db)).toEqual([
      { symbol: "AAPL", quantity: 5, external_trade_id: "ibkr:lot:a" },
      { symbol: "MSFT", quantity: 1, external_trade_id: null },
    ]);
    // TSLA was sold off entirely; its holding (and any notes) stays.
    expect(db.prepare("SELECT COUNT(*) AS n FROM holdings WHERE symbol = 'TSLA'").get()).toEqual({ n: 1 });
    expect(listImportBatches(db)[0]).toMatchObject({ broker: "ibkr", sourceDetail: "api", lotsInserted: 1, closedCount: 2 });
  });

  it("owns IBKR lots by trade id even after their Past imports row is gone", () => {
    const aapl = createHolding(db, { type: "equity", symbol: "AAPL", name: "AAPL", quoteCurrency: "USD" });
    addLot(db, aapl.id, { quantity: 5, costPerUnit: 150, costCurrency: "USD", purchasedAt: "2026-01-02", externalTradeId: "123456789" });
    const plan = planReconcile(db, SYNC_SOURCES.ibkr, [row("AAPL", 5, "ibkr:lot:a")]);
    expect(plan.remove.map((r) => r.symbol)).toEqual(["AAPL"]);
  });

  it("keeps the stored lots of a symbol the broker could not describe", () => {
    seedCsvIbkr();
    const plan = planReconcile(db, SYNC_SOURCES.ibkr, [row("AAPL", 5, "ibkr:lot:a", 150)], ["TSLA"]);
    expect(plan.remove.map((r) => r.symbol)).toEqual(["AAPL"]);
  });

  it("does not start a second sync of a source while one runs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: RevolutXClient = {
      balances: async () => {
        await gate;
        return [];
      },
      transactionsSince: async () => [],
    };
    const first = runSync(db, "revolutx", { revolutXClient: slow, env: {} });
    const second = await runSync(db, "revolutx", { revolutXClient: slow, env: {} });
    expect(second).toMatchObject({ ok: false, error: "A sync for this source is already running" });
    release();
    await expect(first).resolves.toMatchObject({ ok: true });
    // The lock is free again afterwards.
    await expect(runSync(db, "revolutx", { revolutXClient: slow, env: {} })).resolves.toMatchObject({ ok: true });
  });

  it("updates changed lots and records nothing when nothing changed", () => {
    const source = SYNC_SOURCES.ibkr;
    applyReconcile(db, source, planReconcile(db, source, [row("AAPL", 5, "ibkr:lot:a")]));

    const shrunk = planReconcile(db, source, [row("AAPL", 3, "ibkr:lot:a")]);
    expect(shrunk.update).toHaveLength(1);
    applyReconcile(db, source, shrunk);
    expect(lots(db)).toEqual([{ symbol: "AAPL", quantity: 3, external_trade_id: "ibkr:lot:a" }]);

    const batches = listImportBatches(db).length;
    const same = applyReconcile(db, source, planReconcile(db, source, [row("AAPL", 3, "ibkr:lot:a")]));
    expect(same).toMatchObject({ inserted: 0, updated: 0, removed: 0, unchanged: 1, batchId: null });
    expect(listImportBatches(db)).toHaveLength(batches);
  });

  function fakeRevolutX(
    transactions: RevolutXTransaction[],
    balances: Array<{ currency: string; total: string }>,
  ): RevolutXClient {
    return {
      balances: async () => balances,
      transactionsSince: async () => transactions,
    };
  }

  const buy = (id: string, eur: string, btc: string): RevolutXTransaction => ({
    id,
    status: "completed",
    type: "buy",
    source: { amount: eur, currency: "EUR" },
    destination: { amount: btc, currency: "BTC" },
    created_date: Date.UTC(2026, 10, 1),
  });

  it("syncs Revolut X over CSV-imported lots, and a dry run changes nothing", async () => {
    const csvBatch = createImportBatch(db, { name: "Revolut X CSV", broker: "revolutx" });
    const btc = createHolding(db, { type: "crypto", symbol: "BTC", name: "BTC", quoteCurrency: "EUR" });
    addLot(db, btc.id, { quantity: 0.1, costPerUnit: 50_000, costCurrency: "EUR", purchasedAt: "2026-11-01", externalTradeId: "revolutx:abc", importBatchId: csvBatch.id });
    const client = fakeRevolutX([buy("t1", "5000", "0.1")], [{ currency: "BTC", total: "0.1" }]);

    const preview = await runSync(db, "revolutx", { dryRun: true, revolutXClient: client, env: {} });
    expect(preview.ok).toBe(true);
    expect(preview.summary).toMatchObject({ inserted: 1, removed: 1 });
    expect(lots(db).map((l) => l.external_trade_id)).toEqual(["revolutx:abc"]);

    const run = await runSync(db, "revolutx", { revolutXClient: client, env: {} });
    expect(run.ok).toBe(true);
    expect(lots(db)).toEqual([{ symbol: "BTC", quantity: 0.1, external_trade_id: "revolutx:tx:t1" }]);
    expect(lastSyncRun(db, "revolutx")).toMatchObject({ ok: true, dryRun: false });
  });

  it("keeps stored lots when the Revolut X history does not match its balances", async () => {
    const btc = createHolding(db, { type: "crypto", symbol: "BTC", name: "BTC", quoteCurrency: "EUR" });
    addLot(db, btc.id, { quantity: 0.3, costPerUnit: 50_000, costCurrency: "EUR", purchasedAt: "2026-11-01", externalTradeId: "revolutx:abc" });
    const client = fakeRevolutX([buy("t1", "5000", "0.1")], [{ currency: "BTC", total: "0.3" }]);

    const run = await runSync(db, "revolutx", { revolutXClient: client, env: {} });
    expect(run.ok).toBe(false);
    expect(run.error).toMatch(/does not match its balances \(BTC: lots 0.1, balance 0.3\)/);
    expect(lots(db).map((l) => l.external_trade_id)).toEqual(["revolutx:abc"]);
    expect(lastSyncRun(db, "revolutx")).toMatchObject({ ok: false });
  });

  it("fails cleanly when a source is not set up", async () => {
    const run = await runSync(db, "ibkr", { env: {} });
    expect(run).toMatchObject({ ok: false, error: "Set IBKR_FLEX_TOKEN and IBKR_FLEX_QUERY_ID" });
  });
});

describe("syncDue", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
  });

  afterEach(() => db.close());

  function record(startedAt: Date, ok: boolean, dryRun = false) {
    db.prepare(
      `INSERT INTO sync_runs (id, source, started_at, ok, dry_run) VALUES (?, 'ibkr', ?, ?, ?)`,
    ).run(crypto.randomUUID(), startedAt.toISOString(), ok ? 1 : 0, dryRun ? 1 : 0);
  }

  const at = (h: number, m = 0) => new Date(2026, 11, 20, h, m);

  it("runs once a day after the sync hour", () => {
    expect(syncDue(db, "ibkr", at(5, 59), 6)).toBe(false);
    expect(syncDue(db, "ibkr", at(6, 5), 6)).toBe(true);
    record(at(6, 5), true);
    expect(syncDue(db, "ibkr", at(9), 6)).toBe(false);
  });

  it("ignores dry runs and retries a failure an hour later", () => {
    record(at(6, 1), true, true);
    expect(syncDue(db, "ibkr", at(6, 2), 6)).toBe(true);
    record(at(6, 5), false);
    expect(syncDue(db, "ibkr", at(6, 30), 6)).toBe(false);
    expect(syncDue(db, "ibkr", at(7, 10), 6)).toBe(true);
  });
});
