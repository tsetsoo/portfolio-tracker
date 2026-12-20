import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { FifoFxLookup } from "@/lib/import/fifo-net";
import { summarizeImportNotes } from "@/lib/import/notes";
import {
  parseMoney,
  parseRevolutXCsv,
  parseRevolutXDate,
} from "@/lib/revolutx/parse";

const sample = readFileSync(
  path.join(__dirname, "fixtures", "revolutx-statement-sample.csv"),
  "utf8",
);

const eurFx: FifoFxLookup = {
  baseCurrency: "EUR",
  rateToBase: (currency) => (currency === "EUR" ? 1 : null),
};

describe("parseMoney", () => {
  it("reads leading signs, trailing and leading ISO codes, and thousands", () => {
    expect(parseMoney("€2062.34")).toEqual({ amount: 2062.34, currency: "EUR" });
    expect(parseMoney("$79,818.88")).toEqual({ amount: 79818.88, currency: "USD" });
    expect(parseMoney("£1.5")).toEqual({ amount: 1.5, currency: "GBP" });
    expect(parseMoney("12.50 BGN")).toEqual({ amount: 12.5, currency: "BGN" });
    expect(parseMoney("BGN 12.50")).toEqual({ amount: 12.5, currency: "BGN" });
    expect(parseMoney("-€0.35")).toEqual({ amount: -0.35, currency: "EUR" });
    expect(parseMoney("")).toBeNull();
    expect(() => parseMoney("lots")).toThrow("Invalid amount");
  });
});

describe("parseRevolutXDate", () => {
  it("reads the statement's day-month-year format", () => {
    expect(parseRevolutXDate("26 Oct 2026, 18:35:18")).toEqual({
      date: "2026-10-26",
      sortKey: "2026-10-26T18:35:18",
    });
    expect(parseRevolutXDate("1 Dec 2026, 07:05:00").date).toBe("2026-12-01");
    expect(parseRevolutXDate("2026-12-01 07:05:00").date).toBe("2026-12-01");
    expect(() => parseRevolutXDate("someday")).toThrow("Invalid date");
  });
});

describe("parseRevolutXCsv", () => {
  it("turns buys into lots costed from Value, with the fee", () => {
    const { rows } = parseRevolutXCsv(sample, { fx: eurFx });
    const btc = rows.filter((row) => row.symbol === "BTC");
    expect(btc).toHaveLength(2);
    expect(btc[0]).toMatchObject({
      quantity: 0.01,
      costPerUnit: 50_000,
      costCurrency: "EUR",
      fees: 0.45,
      purchasedAt: "2026-11-02",
    });
    expect(btc[1]).toMatchObject({
      quantity: 0.005,
      costPerUnit: 60_000,
      costCurrency: "USD",
      fees: 0.27,
    });
    expect(rows.find((row) => row.symbol === "ETH")).toMatchObject({
      quantity: 0.25,
      costPerUnit: 2000,
      fees: 0.45,
    });
  });

  it("nets sells against zero-cost Learn rewards, FIFO", () => {
    const { rows, errors } = parseRevolutXCsv(sample, { fx: eurFx });
    expect(rows.find((row) => row.symbol === "DOT")).toBeUndefined();
    expect(errors).toContainEqual({ line: 0, message: "Closed position: DOT" });

    const cro = rows.filter((row) => row.symbol === "CRO");
    expect(cro).toHaveLength(1);
    expect(cro[0]).toMatchObject({
      quantity: 1.5,
      costPerUnit: 0,
      costCurrency: "EUR",
      purchasedAt: "2024-08-11",
    });
  });

  it("skips fiat rows and reports no warnings on a clean statement", () => {
    const { errors } = parseRevolutXCsv(sample, { fx: eurFx });
    const fiat = errors.filter((e) => e.message.startsWith("Skipped fiat row"));
    expect(fiat.map((e) => e.line)).toEqual([3, 6, 7]);
    const summary = summarizeImportNotes(errors);
    expect(summary.warnings + summary.other).toBe(0);
  });

  it("gives stable ids, distinct even for identical rows", () => {
    const header = "Symbol,Type,Quantity,Price,Value,Fees,Date";
    const row = 'BTC,Buy - Revolut X,0.01,€50000.00,€500.00,€0.45,"2 Nov 2026, 15:33:27"';
    const csv = [header, row, row].join("\n");
    const first = parseRevolutXCsv(csv).rows.map((r) => r.externalTradeId);
    const again = parseRevolutXCsv(csv).rows.map((r) => r.externalTradeId);
    expect(first).toHaveLength(2);
    expect(new Set(first).size).toBe(2);
    expect(again).toEqual(first);
    expect(first[0]).toMatch(/^revolutx:[0-9a-f]{16}$/);
  });

  it("warns when a sell has nothing to net against", () => {
    const csv = [
      "Symbol,Type,Quantity,Price,Value,Fees,Date",
      'SOL,Sell,1,€100.00,€100.00,€0.10,"2 Nov 2026, 15:33:27"',
    ].join("\n");
    const summary = summarizeImportNotes(parseRevolutXCsv(csv).errors);
    expect(summary.warnings).toBe(1);
  });

  it("rejects a CSV that is not a Revolut X statement", () => {
    const { rows, errors } = parseRevolutXCsv("Date,Pair,Side\n2026-01-01,BTCEUR,BUY");
    expect(rows).toEqual([]);
    expect(errors.at(-1)?.message).toMatch(/^Unrecognized Revolut X CSV/);
  });

  it("keeps ids stable when a later export formats the same trade differently", () => {
    const header = "Symbol,Type,Quantity,Price,Value,Fees,Date";
    const before = parseRevolutXCsv(
      [header, 'BTC,Buy - Revolut X,0.01,"€50,000.00",€500.00,€0.45,"2 Nov 2026, 15:33:27"'].join("\n"),
    ).rows[0]!.externalTradeId;
    const after = parseRevolutXCsv(
      [header, 'BTC,Buy,0.010,€50000.00,"€ 500.00",€0.45,"02 Nov 2026, 15:33:27"'].join("\n"),
    ).rows[0]!.externalTradeId;
    expect(after).toBe(before);
  });

  it("nets withdrawals against lots, and lists buys they used up", () => {
    const csv = [
      "Symbol,Type,Quantity,Price,Value,Fees,Date",
      'BTC,Buy - Revolut X,0.01,€50000.00,€500.00,€0.45,"2 Nov 2026, 15:33:27"',
      'BTC,Buy - Revolut X,0.02,€50000.00,€1000.00,€0.90,"3 Nov 2026, 15:33:27"',
      'BTC,Withdrawal,0.015,,,,"4 Nov 2026, 10:00:00"',
    ].join("\n");
    const { rows, errors, closedTradeIds } = parseRevolutXCsv(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ quantity: 0.015, purchasedAt: "2026-11-03" });
    expect(errors).toContainEqual({
      line: 4,
      message: "Applied withdrawal: 0.015 BTC",
    });
    expect(closedTradeIds).toHaveLength(1);
    expect(closedTradeIds[0]).not.toBe(rows[0]!.externalTradeId);
  });

  it("warns, rather than quietly skipping, on a crypto row of unknown type", () => {
    const csv = [
      "Symbol,Type,Quantity,Price,Value,Fees,Date",
      'ETH,Transfer from Revolut,1,,,,"4 Nov 2026, 10:00:00"',
    ].join("\n");
    const { rows, errors } = parseRevolutXCsv(csv);
    expect(rows).toEqual([]);
    expect(summarizeImportNotes(errors).warnings).toBe(1);
    expect(errors[0]!.message).toContain("Transfer from Revolut");
  });

  it("does not count a buy that failed to parse as sold", () => {
    const csv = [
      "Symbol,Type,Quantity,Price,Value,Fees,Date",
      'BTC,Buy - Revolut X,0.01,,,,"2 Nov 2026, 15:33:27"',
    ].join("\n");
    expect(parseRevolutXCsv(csv).closedTradeIds).toEqual([]);
  });
});
