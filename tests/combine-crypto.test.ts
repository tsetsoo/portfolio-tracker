import { describe, expect, it } from "vitest";

import type { ValuedHolding } from "@/lib/domain/types";
import {
  combineCryptoByCoin,
  cryptoLocation,
} from "@/lib/portfolio/combine-crypto";

function position(
  id: string,
  symbol: string,
  overrides: Partial<ValuedHolding> = {},
  name = id,
): ValuedHolding {
  return {
    holding: {
      id,
      type: "crypto",
      symbol,
      name,
      quoteCurrency: null,
      manualValue: null,
      notes: null,
      updatedAt: "1970-01-01T00:00:00.000Z",
    },
    quantity: 1,
    avgCostPerUnit: 100,
    currentValueBase: 150,
    costBasisBase: 100,
    unrealizedPlBase: 50,
    unrealizedPlPct: 50,
    ...overrides,
  };
}

describe("combineCryptoByCoin", () => {
  it("adds up one coin across wallets and Revolut X, keeping the parts", () => {
    const [btc, eth] = combineCryptoByCoin([
      position("wallet:BTC", "BTC", { quantity: 1, currentValueBase: 40_000, costBasisBase: 30_000, unrealizedPlBase: 10_000 }),
      position("revolutx:BTC", "BTC", { quantity: 0.5, currentValueBase: 20_000, costBasisBase: 25_000, unrealizedPlBase: -5_000 }),
      position("wallet:ETH", "ETH"),
    ]);

    expect(btc).toMatchObject({
      holding: { id: "coin:BTC", symbol: "BTC", name: "Wallets · Revolut X" },
      quantity: 1.5,
      currentValueBase: 60_000,
      costBasisBase: 55_000,
      unrealizedPlBase: 5_000,
      avgCostPerUnit: 55_000 / 1.5,
      spotPrice: 40_000,
      costPartial: false,
    });
    expect(btc!.unrealizedPlPct).toBeCloseTo((5_000 / 55_000) * 100);
    expect(btc!.parts.map((part) => [part.location, part.quantity])).toEqual([
      ["Wallets", 1],
      ["Revolut X", 0.5],
    ]);
    expect(eth!.parts).toHaveLength(1);
    expect(eth!.holding.id).toBe("wallet:ETH");
  });

  it("sums the known costs and flags the row partial when a part's cost is unknown", () => {
    const [bch] = combineCryptoByCoin([
      position("wallet:BCH", "BCH", { costBasisBase: null, unrealizedPlBase: null }),
      position("revolutx:BCH", "BCH", { quantity: 2, currentValueBase: 300, costBasisBase: 200, unrealizedPlBase: 100 }),
    ]);
    expect(bch).toMatchObject({
      quantity: 3,
      currentValueBase: 450,
      costBasisBase: 200,
      unrealizedPlBase: 100,
      unrealizedPlPct: 50,
      avgCostPerUnit: 100,
      costPartial: true,
    });
  });

  it("keeps a coin held in one place exactly as it was", () => {
    const wallet = position(
      "wallet:ETH",
      "ETH",
      { avgCostPerUnit: 1800, costBasisBase: null, unrealizedPlBase: null },
      "ETH (wallets)",
    );
    const [eth] = combineCryptoByCoin([wallet]);
    expect(eth).toMatchObject({
      ...wallet,
      parts: [expect.objectContaining({ location: "Wallets" })],
    });
    expect(eth!.costPartial).toBeUndefined();
  });

  it("prices from priced parts only", () => {
    const [xyz] = combineCryptoByCoin([
      position("wallet:XYZ", "XYZ", { quantity: 1, currentValueBase: 10 }),
      position("revolutx:XYZ", "XYZ", { quantity: 1, currentValueBase: 0, unrealizedPlBase: null }),
    ]);
    expect(xyz!.spotPrice).toBe(10);
    expect(xyz!.costPartial).toBe(true);
  });

  it("names handpicked positions by their venue note", () => {
    expect(
      cryptoLocation(position("handpicked:AVAX", "AVAX", {}, "Currently on Binance")),
    ).toBe("Currently on Binance");
  });
});
