import { describe, expect, it } from "vitest";

import type { RevolutXTransaction } from "@/lib/revolutx/api";
import {
  compareWithBalances,
  lotsFromRevolutXTransactions,
} from "@/lib/revolutx/from-api";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 9, 1);

function tx(
  id: string,
  day: number,
  type: string,
  source?: [string, string, string?],
  destination?: [string, string, string?],
  status = "completed",
): RevolutXTransaction {
  const leg = (l?: [string, string, string?]) =>
    l ? { amount: l[0], currency: l[1], account: l[2] ? { type: l[2] } : undefined } : undefined;
  return {
    id,
    status,
    type,
    source: leg(source),
    destination: leg(destination),
    created_date: T0 + day * DAY,
  };
}

describe("lots from Revolut X transactions", () => {
  it("opens lots at the fiat paid and FIFO-nets sells and sends", () => {
    const result = lotsFromRevolutXTransactions([
      tx("b1", 0, "buy", ["1000", "EUR"], ["0.02", "BTC"]),
      tx("b2", 1, "buy", ["600", "EUR"], ["0.01", "BTC"]),
      tx("s1", 2, "sell", ["0.015", "BTC"], ["800", "EUR"]),
      tx("w1", 3, "send", ["0.005", "BTC", "revolut_x"], ["0.005", "BTC", "external_crypto_wallet"]),
    ]);

    expect(result.errors.map((e) => e.message)).toEqual([
      "Applied sell: 0.015 BTC",
      "Applied withdrawal: 0.005 BTC",
    ]);
    expect(result.rows).toEqual([
      {
        symbol: "BTC",
        quantity: 0.01,
        costPerUnit: 60_000,
        costCurrency: "EUR",
        purchasedAt: "2026-10-02",
        fees: 0,
        externalTradeId: "revolutx:tx:b2",
      },
    ]);
  });

  it("counts rewards at zero cost and leaves staking moves alone", () => {
    const result = lotsFromRevolutXTransactions(
      [
        tx("r1", 0, "reward", undefined, ["0.5", "DOT"]),
        tx("st", 1, "stake", ["0.5", "DOT"]),
        tx("us", 2, "un_stake", undefined, ["0.5", "DOT"]),
      ],
      { fx: { baseCurrency: "EUR", rateToBase: () => 1 } },
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ symbol: "DOT", quantity: 0.5, costPerUnit: 0 });
  });

  it("skips unfinished transactions, fiat conversions and coins outside Revolut X", () => {
    const result = lotsFromRevolutXTransactions([
      tx("p", 0, "buy", ["100", "EUR"], ["0.001", "BTC"], "pending"),
      tx("fx", 0, "buy", ["100", "EUR"], ["108", "USD"]),
      tx("app", 0, "buy", ["100", "EUR"], ["0.001", "BTC", "revolut"]),
    ]);
    expect(result.rows).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("warns when the cost is unknown", () => {
    const result = lotsFromRevolutXTransactions([
      tx("rc", 0, "receive", ["1", "ETH", "external_crypto_wallet"], ["1", "ETH", "revolut_x"]),
      tx("x", 1, "buy", ["0.5", "ETH"], ["0.02", "BTC"]),
      tx("odd", 2, "airdrop", undefined, ["1", "ETH"]),
    ]);
    expect(result.rows.map((r) => [r.symbol, r.quantity, r.costPerUnit]).sort()).toEqual([
      ["BTC", 0.02, 0],
      ["ETH", 0.5, 0],
    ]);
    expect(result.errors.map((e) => e.message).filter((m) => !m.startsWith("Applied"))).toEqual([
      expect.stringMatching(/^Received ETH/),
      expect.stringMatching(/^BTC bought with ETH/),
      expect.stringMatching(/Unrecognized Revolut X transaction type "airdrop"/),
    ]);
  });
});

describe("compareWithBalances", () => {
  const row = (symbol: string, quantity: number) => ({
    symbol,
    quantity,
    costPerUnit: 1,
    costCurrency: "EUR",
    purchasedAt: "2026-10-01",
    fees: 0,
    externalTradeId: null,
  });

  it("accepts rounding and ignores fiat balances", () => {
    expect(
      compareWithBalances(
        [row("BTC", 0.5), row("BTC", 0.25)],
        [
          { currency: "BTC", total: "0.7501" },
          { currency: "EUR", total: "123.45" },
        ],
      ),
    ).toEqual([]);
  });

  it("names coins whose lots and balance differ", () => {
    expect(
      compareWithBalances(
        [row("BTC", 0.5), row("ETH", 2)],
        [
          { currency: "BTC", total: "0.6" },
          { currency: "SOL", total: "3" },
          { currency: "ETH", total: "2" },
        ],
      ),
    ).toEqual([
      { symbol: "BTC", lots: 0.5, balance: 0.6 },
      { symbol: "SOL", lots: 0, balance: 3 },
    ]);
  });
});
