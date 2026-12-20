import { readFileSync } from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { migrate } from "@/lib/db/migrate";
import { addLot, createHolding } from "@/lib/holdings-repo";
import { listImportBatches } from "@/lib/import/batches";
import { commitImportWithBatch } from "@/lib/import/commit-with-batch";
import { previewRevolutXImport } from "@/lib/revolutx/commit";

const sample = readFileSync(
  path.join(__dirname, "fixtures", "revolutx-statement-sample.csv"),
  "utf8",
);

describe("Revolut X import commit", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });

  afterEach(() => {
    db.close();
  });

  it("imports as a revolutx batch, then treats a re-import as duplicates", () => {
    const preview = previewRevolutXImport(db, sample);
    expect(preview.toInsert).toHaveLength(4);

    const result = commitImportWithBatch(db, preview.toInsert, {
      name: "Revolut X 2026-12-20",
      broker: "revolutx",
      sourceDetail: "statement",
    });
    expect(result.inserted).toBe(4);

    const [batch] = listImportBatches(db);
    expect(batch).toMatchObject({ broker: "revolutx", lotsInserted: 4 });

    const holdings = db
      .prepare("SELECT symbol, type FROM holdings ORDER BY symbol")
      .all();
    expect(holdings).toEqual([
      { symbol: "BTC", type: "crypto" },
      { symbol: "CRO", type: "crypto" },
      { symbol: "ETH", type: "crypto" },
    ]);

    const again = previewRevolutXImport(db, sample);
    expect(again.toInsert).toEqual([]);
    expect(again.duplicates).toHaveLength(4);
  });

  it("applies a later statement's sells to lots an earlier import stored", () => {
    const header = "Symbol,Type,Quantity,Price,Value,Fees,Date";
    const buyA = 'BTC,Buy - Revolut X,0.01,€50000.00,€500.00,€0.40,"2 Nov 2026, 15:33:27"';
    const buyB = 'BTC,Buy - Revolut X,0.02,€50000.00,€1000.00,€0.80,"3 Nov 2026, 15:33:27"';
    const buyC = 'ETH,Buy - Revolut X,1,€2000.00,€2000.00,€1.00,"3 Nov 2026, 15:34:00"';
    const first = previewRevolutXImport(db, [header, buyA, buyB, buyC].join("\n"));
    commitImportWithBatch(db, first.toInsert, {
      name: "December",
      broker: "revolutx",
    });

    const later = [
      header,
      buyA,
      buyB,
      buyC,
      'BTC,Sell,0.015,€60000.00,€900.00,€0.80,"5 Jan 2027, 10:00:00"',
      'SOL,Buy - Revolut X,2,€100.00,€200.00,€0.20,"6 Jan 2027, 10:00:00"',
    ].join("\n");
    const preview = previewRevolutXImport(db, later);
    expect(preview.toInsert.map((r) => r.symbol)).toEqual(["SOL"]);
    expect(preview.toUpdate).toHaveLength(1);
    expect(preview.toUpdate[0]).toMatchObject({
      symbol: "BTC",
      quantity: 0.015,
      storedQuantity: 0.02,
    });
    expect(preview.toClose).toEqual([
      expect.objectContaining({ symbol: "BTC", quantity: 0.01 }),
    ]);
    expect(preview.duplicates.map((r) => r.symbol)).toEqual(["ETH"]);

    const result = commitImportWithBatch(
      db,
      [...preview.toInsert, ...preview.toUpdate],
      {
        name: "January",
        broker: "revolutx",
        closedTradeIds: preview.toClose.map((lot) => lot.externalTradeId),
      },
    );
    expect(result).toMatchObject({ inserted: 1, updated: 1, closed: 1 });

    const lots = db
      .prepare(
        `SELECT h.symbol, l.quantity, ROUND(l.fees, 6) AS fees
         FROM lots l JOIN holdings h ON h.id = l.holding_id
         ORDER BY h.symbol, l.purchased_at`,
      )
      .all();
    expect(lots).toEqual([
      { symbol: "BTC", quantity: 0.015, fees: 0.6 },
      { symbol: "ETH", quantity: 1, fees: 1 },
      { symbol: "SOL", quantity: 2, fees: 0.2 },
    ]);

    const settled = previewRevolutXImport(db, later);
    expect(settled.toInsert).toEqual([]);
    expect(settled.toUpdate).toEqual([]);
    expect(settled.toClose).toEqual([]);
  });

  it("never deletes a lot outside the Revolut X namespace", () => {
    const holding = createHolding(db, {
      type: "crypto",
      symbol: "BTC",
      name: "BTC",
      quoteCurrency: "EUR",
    });
    addLot(db, holding.id, {
      quantity: 1,
      costPerUnit: 1,
      costCurrency: "EUR",
      purchasedAt: "2026-01-01",
      fees: 0,
      externalTradeId: "binance:1",
    });
    commitImportWithBatch(db, [], {
      name: "x",
      broker: "revolutx",
      closedTradeIds: ["binance:1"],
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM lots").get()).toEqual({ n: 1 });
  });
});
