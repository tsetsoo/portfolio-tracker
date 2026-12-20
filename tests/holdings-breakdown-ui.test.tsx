import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { HoldingsList } from "@/components/HoldingsList";
import { HoldingsTable } from "@/components/HoldingsTable";
import type { ValuedHolding } from "@/lib/domain/types";
import { combineCryptoByCoin } from "@/lib/portfolio/combine-crypto";

function position(id: string, symbol: string, value: number): ValuedHolding {
  return {
    holding: {
      id,
      type: "crypto",
      symbol,
      name: id,
      quoteCurrency: null,
      manualValue: null,
      notes: null,
      updatedAt: "1970-01-01T00:00:00.000Z",
    },
    quantity: 1,
    avgCostPerUnit: 1,
    currentValueBase: value,
    costBasisBase: 1,
    unrealizedPlBase: value - 1,
    unrealizedPlPct: null,
  };
}

const combined = combineCryptoByCoin([
  position("wallet:BTC", "BTC", 400),
  position("revolutx:BTC", "BTC", 200),
  position("wallet:LINK", "LINK", 50),
]);

describe("combined crypto rows", () => {
  it("renders one table row per coin, collapsed, with a toggle only where it is held in several places", () => {
    const html = renderToStaticMarkup(
      <HoldingsTable holdings={combined} currency="EUR" />,
    );
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(1);
    expect(html).toContain("Wallets · Revolut X");
    expect(html).toContain("€600.00");
    // Parts stay hidden until expanded.
    expect(html).not.toContain("€200.00");
  });

  it("does the same in the mobile list", () => {
    const html = renderToStaticMarkup(
      <HoldingsList holdings={combined} currency="EUR" />,
    );
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(1);
    expect(html).toContain("€600.00");
    expect(html).not.toContain("€200.00");
  });
});
