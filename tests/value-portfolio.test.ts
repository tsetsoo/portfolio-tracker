import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { migrate } from "@/lib/db/migrate";
import {
  valueOverviewPortfolio,
  valuePortfolio,
} from "@/lib/portfolio/value-portfolio";
import type { QuoteService } from "@/lib/quotes/types";

const databases: Database.Database[] = [];

function makeDb(): Database.Database {
  const db = new Database(":memory:");
  databases.push(db);
  migrate(db);
  return db;
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

describe("valuePortfolio", () => {
  it("values database holdings with injected quotes and marks stale prices", async () => {
    const db = makeDb();
    db.exec(`
      UPDATE settings SET base_currency = 'EUR' WHERE id = 1;
      INSERT INTO holdings
        (id, type, symbol, name, quote_currency, manual_value, notes, updated_at)
      VALUES
        ('equity-1', 'equity', 'ACME', 'Acme Corp', 'USD', NULL, NULL, '2026-07-20'),
        ('manual-1', 'manual', NULL, 'Emergency fund', 'GBP', 500, NULL, '2026-07-20');
      INSERT INTO lots
        (id, holding_id, quantity, cost_per_unit, cost_currency, purchased_at, fees)
      VALUES
        ('lot-1', 'equity-1', 10, 80, 'USD', '2025-01-01', 0);
    `);

    const getQuote: QuoteService["getQuote"] = vi.fn(async () => ({
      price: 100,
      currency: "USD",
      stale: true,
      fetchedAt: "2026-07-25T09:00:00.000Z",
    }));
    const getFxRate: QuoteService["getFxRate"] = vi.fn(
      async (from, to) => {
        const rates: Record<string, number> = {
          "USD>EUR": 0.9,
          "GBP>EUR": 1.2,
        };
        return { rate: rates[`${from}>${to}`], stale: false };
      },
    );

    const valuation = await valuePortfolio(db, {
      forceRefresh: true,
      getQuote,
      getFxRate,
      now: () => new Date("2026-07-25T12:00:00.000Z"),
    });

    expect(valuation).toMatchObject({
      baseCurrency: "EUR",
      totalBase: 1500,
      totalCostBase: 720,
      unrealizedPlBase: 180,
      pricesOutdated: true,
      asOf: "2026-07-25T12:00:00.000Z",
    });
    expect(valuation.holdings).toHaveLength(2);
    expect(valuation.holdings[0]).toMatchObject({
      quantity: 10,
      currentValueBase: 900,
      costBasisBase: 720,
      unrealizedPlBase: 180,
    });
    expect(valuation.holdings[1]).toMatchObject({
      quantity: 0,
      currentValueBase: 600,
      costBasisBase: null,
      unrealizedPlBase: null,
    });
    expect(getQuote).toHaveBeenCalledWith("ACME", "equity", {
      force: true,
      preferredCurrency: "USD",
    });
  });

  it("keeps valuing other holdings when a quote fetch rejects", async () => {
    const db = makeDb();
    db.exec(`
      UPDATE settings SET base_currency = 'EUR' WHERE id = 1;
      INSERT INTO holdings
        (id, type, symbol, name, quote_currency, manual_value, notes, updated_at)
      VALUES
        ('equity-bad', 'equity', 'BAD', 'Bad Co', 'USD', NULL, NULL, '2026-07-20'),
        ('equity-good', 'equity', 'GOOD', 'Good Co', 'USD', NULL, NULL, '2026-07-20');
      INSERT INTO lots
        (id, holding_id, quantity, cost_per_unit, cost_currency, purchased_at, fees)
      VALUES
        ('lot-bad', 'equity-bad', 10, 50, 'USD', '2025-01-01', 0),
        ('lot-good', 'equity-good', 5, 20, 'USD', '2025-01-01', 0);
    `);

    const getQuote: QuoteService["getQuote"] = vi.fn(
      async (symbol: string) => {
        if (symbol === "BAD") {
          throw new Error("quote provider unreachable");
        }
        return {
          price: 30,
          currency: "USD",
          stale: false,
          fetchedAt: "2026-07-25T09:00:00.000Z",
        };
      },
    );
    const getFxRate: QuoteService["getFxRate"] = vi.fn(async () => ({
      rate: 1,
      stale: false,
    }));

    const valuation = await valuePortfolio(db, {
      getQuote,
      getFxRate,
      now: () => new Date("2026-07-25T12:00:00.000Z"),
    });

    expect(valuation.pricesOutdated).toBe(true);
    expect(valuation.holdings).toHaveLength(2);

    const bad = valuation.holdings.find(
      (h) => h.holding.symbol === "BAD",
    );
    const good = valuation.holdings.find(
      (h) => h.holding.symbol === "GOOD",
    );

    expect(bad).toMatchObject({
      currentValueBase: 0,
      unrealizedPlBase: null,
      unrealizedPlPct: null,
    });
    expect(good).toMatchObject({
      currentValueBase: 150,
      unrealizedPlBase: 50,
    });
  });

  it("keeps valuing other holdings when an FX rate fetch rejects", async () => {
    const db = makeDb();
    db.exec(`
      UPDATE settings SET base_currency = 'EUR' WHERE id = 1;
      INSERT INTO holdings
        (id, type, symbol, name, quote_currency, manual_value, notes, updated_at)
      VALUES
        ('equity-1', 'equity', 'ACME', 'Acme Corp', 'USD', NULL, NULL, '2026-07-20'),
        ('manual-1', 'manual', NULL, 'Cash', 'EUR', 200, NULL, '2026-07-20');
      INSERT INTO lots
        (id, holding_id, quantity, cost_per_unit, cost_currency, purchased_at, fees)
      VALUES
        ('lot-1', 'equity-1', 10, 80, 'USD', '2025-01-01', 0);
    `);

    const getQuote: QuoteService["getQuote"] = vi.fn(async () => ({
      price: 100,
      currency: "USD",
      stale: false,
      fetchedAt: "2026-07-25T09:00:00.000Z",
    }));
    const getFxRate: QuoteService["getFxRate"] = vi.fn(async () => {
      throw new Error("fx provider unreachable");
    });

    const valuation = await valuePortfolio(db, {
      getQuote,
      getFxRate,
      now: () => new Date("2026-07-25T12:00:00.000Z"),
    });

    expect(valuation.pricesOutdated).toBe(true);
    expect(valuation.holdings).toHaveLength(2);

    const equity = valuation.holdings.find(
      (h) => h.holding.symbol === "ACME",
    );
    const manual = valuation.holdings.find((h) => h.holding.type === "manual");

    // USD>EUR is missing, so the equity holding falls back to unpriced.
    expect(equity).toMatchObject({
      currentValueBase: 0,
      unrealizedPlBase: null,
      unrealizedPlPct: null,
    });
    // The manual holding is already in EUR (base currency), so it needs no
    // FX conversion and values normally.
    expect(manual).toMatchObject({
      currentValueBase: 200,
    });
  });

  it("values crypto market price even when a lot cost currency lacks FX", async () => {
    const db = makeDb();
    db.exec(`
      UPDATE settings SET base_currency = 'EUR' WHERE id = 1;
      INSERT INTO holdings
        (id, type, symbol, name, quote_currency, manual_value, notes, updated_at)
      VALUES
        ('btc-1', 'crypto', 'BTC', 'BTC', 'CRO', NULL, NULL, '2026-07-20');
      INSERT INTO lots
        (id, holding_id, quantity, cost_per_unit, cost_currency, purchased_at, fees)
      VALUES
        ('lot-eur', 'btc-1', 0.1, 50000, 'EUR', '2025-01-01', 0),
        ('lot-cro', 'btc-1', 0.01, 100, 'CRO', '2025-02-01', 0);
    `);

    const getQuote: QuoteService["getQuote"] = vi.fn(async () => ({
      price: 55893,
      currency: "EUR",
      stale: false,
      fetchedAt: "2026-07-25T09:00:00.000Z",
    }));
    const getFxRate: QuoteService["getFxRate"] = vi.fn(async () => {
      throw new Error("no CRO rate");
    });

    const valuation = await valuePortfolio(db, {
      getQuote,
      getFxRate,
      now: () => new Date("2026-07-25T12:00:00.000Z"),
    });

    expect(getQuote).toHaveBeenCalledWith("BTC", "crypto", {
      force: undefined,
      preferredCurrency: undefined,
    });
    expect(valuation.holdings[0]).toMatchObject({
      quantity: 0.11,
      currentValueBase: 0.11 * 55893,
      costBasisBase: null,
      unrealizedPlBase: null,
    });
  });

  it("returns zero totals for an empty portfolio without quote calls", async () => {
    const db = makeDb();
    const getQuote: QuoteService["getQuote"] = vi.fn();
    const getFxRate: QuoteService["getFxRate"] = vi.fn();

    const valuation = await valuePortfolio(db, {
      getQuote,
      getFxRate,
      now: () => new Date("2026-07-25T12:00:00.000Z"),
    });

    expect(valuation).toEqual({
      baseCurrency: "EUR",
      totalBase: 0,
      totalCostBase: 0,
      unrealizedPlBase: 0,
      holdings: [],
      pricesOutdated: false,
      asOf: "2026-07-25T12:00:00.000Z",
    });
  });

  it("shows Revolut X lots on the overview, where other exchange lots stay out", async () => {
    const db = makeDb();
    db.exec(`
      UPDATE settings SET base_currency = 'EUR' WHERE id = 1;
      INSERT INTO holdings
        (id, type, symbol, name, quote_currency, manual_value, notes, updated_at)
      VALUES
        ('btc', 'crypto', 'BTC', 'BTC', 'CRO', NULL, NULL, '2026-07-20');
      INSERT INTO lots
        (id, holding_id, quantity, cost_per_unit, cost_currency, purchased_at, fees, external_trade_id)
      VALUES
        ('l1', 'btc', 0.01, 50000, 'EUR', '2026-11-02', 1, 'revolutx:aaa'),
        ('l2', 'btc', 0.005, 60000, 'USD', '2026-11-03', 0, 'revolutx:bbb'),
        ('l3', 'btc', 0.5, 10000, 'EUR', '2021-01-01', 0, 'cryptocom:old');
    `);

    const valuation = await valueOverviewPortfolio(db, {
      getCryptoQuotes: async (symbols) =>
        new Map(
          symbols.map((symbol) => [
            symbol,
            {
              price: 40000,
              currency: "EUR",
              stale: false,
              fetchedAt: "2026-12-20T00:00:00.000Z",
            },
          ]),
        ),
      getQuote: async () => {
        throw new Error("no equities here");
      },
      getFxRate: async (from) => ({
        rate: from === "USD" ? 0.9 : 1,
        stale: false,
      }),
    });

    const btc = valuation.holdings.filter((h) => h.holding.symbol === "BTC");
    expect(btc).toHaveLength(1);
    expect(btc[0]).toMatchObject({
      holding: { id: "revolutx:BTC", name: "On Revolut X" },
      quantity: 0.015,
      currentValueBase: 600,
      // €501 for the EUR lot, $300 × 0.9 = €270 for the USD lot.
      costBasisBase: 771,
    });
  });

  it("leaves Revolut X rows out when exchange crypto holdings are valued directly", async () => {
    const db = makeDb();
    db.exec(`
      INSERT INTO holdings
        (id, type, symbol, name, quote_currency, manual_value, notes, updated_at)
      VALUES ('btc', 'crypto', 'BTC', 'BTC', 'EUR', NULL, NULL, '2026-07-20');
      INSERT INTO lots
        (id, holding_id, quantity, cost_per_unit, cost_currency, purchased_at, fees, external_trade_id)
      VALUES ('l1', 'btc', 0.01, 50000, 'EUR', '2026-11-02', 0, 'revolutx:aaa');
    `);
    const valuation = await valuePortfolio(db, {
      getCryptoQuotes: async () => new Map(),
      getFxRate: async () => ({ rate: 1, stale: false }),
    });
    expect(valuation.holdings.map((h) => h.holding.id)).toEqual(["btc"]);
  });

  it("keeps prices current when a Revolut X coin is unlisted or a cost rate is missing", async () => {
    const db = makeDb();
    db.exec(`
      UPDATE settings SET base_currency = 'EUR' WHERE id = 1;
      INSERT INTO holdings
        (id, type, symbol, name, quote_currency, manual_value, notes, updated_at)
      VALUES
        ('btc', 'crypto', 'BTC', 'BTC', 'EUR', NULL, NULL, '2026-07-20'),
        ('zzz', 'crypto', 'ZZZNOTACOIN', 'ZZZ', 'EUR', NULL, NULL, '2026-07-20');
      INSERT INTO lots
        (id, holding_id, quantity, cost_per_unit, cost_currency, purchased_at, fees, external_trade_id)
      VALUES
        ('l1', 'btc', 0.01, 50000, 'XTS', '2026-11-02', 0, 'revolutx:aaa'),
        ('l2', 'zzz', 5, 1, 'EUR', '2026-11-02', 0, 'revolutx:bbb');
    `);
    const asked: string[] = [];

    const valuation = await valueOverviewPortfolio(db, {
      getCryptoQuotes: async (symbols) => {
        asked.push(...symbols);
        return new Map(
          symbols.map((symbol) => [
            symbol,
            { price: 40000, currency: "EUR", stale: false, fetchedAt: "2026-12-20T00:00:00.000Z" },
          ]),
        );
      },
      getQuote: async () => {
        throw new Error("no equities here");
      },
      getFxRate: async (from) => {
        if (from === "XTS") throw new Error("not quoted");
        return { rate: 1, stale: false };
      },
    });

    expect(asked).not.toContain("ZZZNOTACOIN");
    expect(valuation.pricesOutdated).toBe(false);
    const byId = new Map(valuation.holdings.map((h) => [h.holding.id, h]));
    expect(byId.get("revolutx:BTC")).toMatchObject({
      quantity: 0.01,
      currentValueBase: 400,
      costBasisBase: null,
    });
    expect(byId.get("revolutx:ZZZNOTACOIN")).toMatchObject({
      quantity: 5,
      currentValueBase: 0,
    });
  });
});
