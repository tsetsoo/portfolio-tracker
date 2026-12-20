import type { ValuedHolding } from "@/lib/domain/types";

/**
 * One coin, totalled across everywhere it is held: tracked wallets, Revolut
 * X, handpicked exchange positions, stored holdings. `parts` keeps each
 * source so the UI can show where the coin sits.
 */
export type CombinedCryptoHolding = ValuedHolding & {
  parts: Array<ValuedHolding & { location: string }>;
  /** Price per unit from the priced parts only; null when none is priced. */
  spotPrice?: number | null;
  /** True when some part's cost is unknown: cost and P&L cover the rest. */
  costPartial?: boolean;
};

/** Where a valued crypto position sits, for the per-coin breakdown. */
export function cryptoLocation(item: ValuedHolding): string {
  const id = item.holding.id;
  if (id.startsWith("wallet:")) return "Wallets";
  if (id.startsWith("revolutx:")) return "Revolut X";
  // Handpicked rows carry their venue note ("Currently on Binance") as name.
  return item.holding.name;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/**
 * Groups crypto positions by symbol. A coin held in one place keeps its row
 * as it was. For a coin held in several places, quantity and value add up;
 * cost and P&L add up over the parts that have them, flagged `costPartial`
 * when a part's cost is unknown, which matches how the portfolio totals
 * already treat an unknown cost. The price comes from priced parts only, so
 * an unpriced part (value 0) does not drag it down.
 */
export function combineCryptoByCoin(
  holdings: ValuedHolding[],
): CombinedCryptoHolding[] {
  const bySymbol = new Map<string, ValuedHolding[]>();
  for (const item of holdings) {
    const symbol = (item.holding.symbol ?? item.holding.name).toUpperCase();
    const group = bySymbol.get(symbol) ?? [];
    group.push(item);
    bySymbol.set(symbol, group);
  }

  return [...bySymbol].map(([symbol, group]) => {
    const parts = [...group]
      .sort((a, b) => b.currentValueBase - a.currentValueBase)
      .map((item) => ({ ...item, location: cryptoLocation(item) }));

    if (parts.length === 1) {
      return { ...group[0]!, parts };
    }

    const quantity = sum(parts.map((part) => part.quantity));
    const currentValueBase = sum(parts.map((part) => part.currentValueBase));

    const costed = parts.filter((part) => part.costBasisBase != null);
    const costBasisBase =
      costed.length > 0 ? sum(costed.map((part) => part.costBasisBase!)) : null;
    const costedQuantity = sum(costed.map((part) => part.quantity));

    const withPl = parts.filter((part) => part.unrealizedPlBase != null);
    const unrealizedPlBase =
      withPl.length > 0 ? sum(withPl.map((part) => part.unrealizedPlBase!)) : null;
    const plCost = sum(withPl.map((part) => part.costBasisBase ?? 0));

    const priced = parts.filter(
      (part) => part.currentValueBase > 0 && part.quantity > 0,
    );
    const pricedQuantity = sum(priced.map((part) => part.quantity));

    return {
      holding: {
        id: `coin:${symbol}`,
        type: "crypto",
        symbol,
        name: [...new Set(parts.map((part) => part.location))].join(" · "),
        quoteCurrency: null,
        manualValue: null,
        notes: null,
        updatedAt: new Date(0).toISOString(),
      },
      quantity,
      avgCostPerUnit:
        costBasisBase != null && costedQuantity > 0
          ? costBasisBase / costedQuantity
          : null,
      currentValueBase,
      costBasisBase,
      unrealizedPlBase,
      unrealizedPlPct:
        unrealizedPlBase != null && plCost !== 0
          ? (unrealizedPlBase / plCost) * 100
          : null,
      parts,
      spotPrice:
        pricedQuantity > 0
          ? sum(priced.map((part) => part.currentValueBase)) / pricedQuantity
          : null,
      costPartial:
        costed.length < parts.length || withPl.length < parts.length,
    };
  });
}
