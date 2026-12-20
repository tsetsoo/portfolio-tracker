import { describe, expect, it } from "vitest";

import { fetchFlexStatement, parseFlexOpenPositions } from "@/lib/ibkr/flex";

function statement(positions: string): string {
  return `<FlexQueryResponse queryName="positions" type="AF">
<FlexStatements count="1">
<FlexStatement accountId="U1" fromDate="20261219" toDate="20261219">
<OpenPositions>
${positions}
</OpenPositions>
</FlexStatement>
</FlexStatements>
</FlexQueryResponse>`;
}

describe("parseFlexOpenPositions", () => {
  it("uses lot-level rows when the query has them", () => {
    const xml = statement(`
<OpenPosition accountId="U1" currency="USD" assetCategory="STK" symbol="AAPL" conid="265598" position="10" costBasisPrice="190.5" levelOfDetail="SUMMARY" openDateTime="" />
<OpenPosition accountId="U1" currency="USD" assetCategory="STK" symbol="AAPL" conid="265598" position="4" costBasisPrice="180" levelOfDetail="LOT" openDateTime="20251209;093015" />
<OpenPosition accountId="U1" currency="USD" assetCategory="STK" symbol="AAPL" conid="265598" position="6" costBasisPrice="197.5" levelOfDetail="LOT" openDateTime="20260115;150000" />
<OpenPosition accountId="U1" currency="USD" assetCategory="OPT" symbol="AAPL 270115C00200000" conid="9" position="1" costBasisPrice="5" levelOfDetail="LOT" openDateTime="20260115;150000" />
`);
    const result = parseFlexOpenPositions(xml);
    expect(result.rows).toEqual([
      {
        symbol: "AAPL",
        quantity: 4,
        costPerUnit: 180,
        costCurrency: "USD",
        purchasedAt: "2025-12-09",
        fees: 0,
        externalTradeId: "ibkr:lot:U1|265598|20251209;093015",
      },
      expect.objectContaining({ quantity: 6, purchasedAt: "2026-01-15" }),
    ]);
    expect(result.errors).toEqual([
      { line: 4, message: "Skipped AAPL 270115C00200000: asset category OPT" },
    ]);
    expect(result.skippedSymbols).toEqual(["AAPL 270115C00200000"]);
  });

  it("decides lots or summary per position", () => {
    const xml = statement(`
<OpenPosition accountId="U1" currency="USD" assetCategory="STK" symbol="AAPL" conid="1" position="4" costBasisPrice="180" levelOfDetail="LOT" openDateTime="20251209;093015" />
<OpenPosition accountId="U1" currency="USD" assetCategory="STK" symbol="AAPL" conid="1" position="4" costBasisPrice="180" levelOfDetail="SUMMARY" />
<OpenPosition accountId="U1" currency="USD" assetCategory="STK" symbol="NVDA" conid="2" position="2" costBasisPrice="120" levelOfDetail="SUMMARY" reportDate="20261219" />
`);
    expect(parseFlexOpenPositions(xml).rows.map((r) => [r.symbol, r.quantity])).toEqual([
      ["AAPL", 4],
      ["NVDA", 2],
    ]);
  });

  it("lists a symbol it could not read whole, and leaves out its other lots", () => {
    const xml = statement(`
<OpenPosition accountId="U1" currency="USD" assetCategory="STK" symbol="TSLA" conid="3" position="1" costBasisPrice="200" levelOfDetail="LOT" openDateTime="20260105;100000" />
<OpenPosition accountId="U1" currency="USD" assetCategory="STK" symbol="TSLA" conid="3" position="1" costBasisPrice="210" levelOfDetail="LOT" openDateTime="" />
`);
    const result = parseFlexOpenPositions(xml);
    expect(result.rows).toEqual([]);
    expect(result.skippedSymbols).toEqual(["TSLA"]);
    expect(result.errors[0]!.message).toMatch(/TSLA: no open date/);
  });

  it("falls back to one lot per position at its average cost", () => {
    const xml = statement(
      `<OpenPosition accountId="U1" currency="EUR" assetCategory="STK" symbol="smh" conid="1" position="3" costBasisPrice="250.25" levelOfDetail="SUMMARY" holdingPeriodDateTime="20260301;100000" reportDate="20261219" />`,
    );
    expect(parseFlexOpenPositions(xml).rows).toEqual([
      expect.objectContaining({ symbol: "SMH", quantity: 3, costPerUnit: 250.25, costCurrency: "EUR", purchasedAt: "2026-03-01" }),
    ]);
  });

  it("explains a query in the wrong shape", () => {
    expect(parseFlexOpenPositions("Symbol,Quantity\nAAPL,1").fatal).toMatch(/XML/);
    expect(
      parseFlexOpenPositions("<FlexQueryResponse><Trades/></FlexQueryResponse>").fatal,
    ).toMatch(/Open Positions/);
    // A statement that only holds non-stocks is not broken: nothing to sync.
    const onlyOptions = parseFlexOpenPositions(
      statement(`<OpenPosition currency="USD" assetCategory="OPT" symbol="X C1" position="1" costBasisPrice="1" levelOfDetail="SUMMARY" reportDate="20261219" />`),
    );
    expect(onlyOptions.fatal).toBeUndefined();
  });
});

describe("fetchFlexStatement", () => {
  const sent = `<FlexStatementResponse timestamp="x"><Status>Success</Status><ReferenceCode>REF1</ReferenceCode><Url>https://example.test/GetStatement</Url></FlexStatementResponse>`;
  const notReady = `<FlexStatementResponse><Status>Warn</Status><ErrorCode>1019</ErrorCode><ErrorMessage>Statement generation in progress.</ErrorMessage></FlexStatementResponse>`;

  it("asks for the statement, then polls until it is ready", async () => {
    const urls: string[] = [];
    const replies = [sent, notReady, statement("")];
    const body = await fetchFlexStatement(
      { token: "tok", queryId: "123" },
      {
        sleep: async () => {},
        fetchImpl: (async (url: string) => {
          urls.push(url);
          return new Response(replies.shift()!);
        }) as unknown as typeof fetch,
      },
    );
    expect(body).toContain("<FlexQueryResponse");
    expect(urls[0]).toMatch(/\/SendRequest\?t=tok&q=123&v=3$/);
    expect(urls[1]).toBe("https://example.test/GetStatement?t=tok&q=REF1&v=3");
    expect(urls).toHaveLength(3);
  });

  it("reports IBKR's error message", async () => {
    const refused = `<FlexStatementResponse><Status>Fail</Status><ErrorCode>1012</ErrorCode><ErrorMessage>Token has expired.</ErrorMessage></FlexStatementResponse>`;
    await expect(
      fetchFlexStatement(
        { token: "old", queryId: "123" },
        { fetchImpl: (async () => new Response(refused)) as unknown as typeof fetch },
      ),
    ).rejects.toThrow("IBKR Flex: Token has expired.");
  });
});
