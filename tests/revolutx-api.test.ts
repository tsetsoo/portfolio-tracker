import { generateKeyPairSync, verify } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  buildQueryString,
  createRevolutXClient,
  signRevolutXRequest,
  type RevolutXTransaction,
} from "@/lib/revolutx/api";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

function tx(id: string, created: number): RevolutXTransaction {
  return {
    id,
    status: "completed",
    type: "reward",
    destination: { amount: "1", currency: "ETH" },
    created_date: created,
  };
}

describe("Revolut X API client", () => {
  it("signs timestamp + method + path + query with Ed25519", () => {
    const signature = signRevolutXRequest(
      privateKey,
      "1700000000000",
      "get",
      "/api/1.0/transactions",
      "end_date=2&start_date=1",
    );
    const message = "1700000000000GET/api/1.0/transactions" + "end_date=2&start_date=1";
    expect(
      verify(null, Buffer.from(message), publicKey, Buffer.from(signature, "base64")),
    ).toBe(true);
  });

  it("sorts query parameters and drops undefined ones", () => {
    expect(buildQueryString({ start_date: 1, cursor: undefined, end_date: 2, limit: 5 })).toBe(
      "end_date=2&limit=5&start_date=1",
    );
  });

  it("sends the auth headers and a signature that matches the request", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const client = createRevolutXClient(
      { apiKey: "key-1", privateKey },
      {
        now: () => 1_700_000_000_000,
        fetchImpl: (async (url: string, init: RequestInit) => {
          calls.push({ url, headers: init.headers as Record<string, string> });
          return json([{ currency: "BTC", total: "0.5" }]);
        }) as unknown as typeof fetch,
      },
    );

    await expect(client.balances()).resolves.toEqual([{ currency: "BTC", total: "0.5" }]);
    const { url, headers } = calls[0]!;
    expect(url).toBe("https://revx.revolut.com/api/1.0/balances");
    expect(headers["X-Revx-API-Key"]).toBe("key-1");
    expect(headers["X-Revx-Timestamp"]).toBe("1700000000000");
    expect(
      verify(
        null,
        Buffer.from("1700000000000GET/api/1.0/balances"),
        publicKey,
        Buffer.from(headers["X-Revx-Signature"]!, "base64"),
      ),
    ).toBe(true);
  });

  it("waits out a 429 for the time Retry-After gives", async () => {
    const waits: number[] = [];
    let calls = 0;
    const client = createRevolutXClient(
      { apiKey: "k", privateKey },
      {
        sleep: async (ms) => void waits.push(ms),
        fetchImpl: (async () => {
          calls += 1;
          return calls === 1
            ? new Response("{}", { status: 429, headers: { "Retry-After": "1500" } })
            : json([]);
        }) as unknown as typeof fetch,
      },
    );
    await client.balances();
    expect(calls).toBe(2);
    expect(waits).toEqual([1500]);
  });

  it("waits at least a second however small Retry-After is", async () => {
    const waits: number[] = [];
    let calls = 0;
    const client = createRevolutXClient(
      { apiKey: "k", privateKey },
      {
        sleep: async (ms) => void waits.push(ms),
        fetchImpl: (async () => {
          calls += 1;
          return calls === 1
            ? new Response("{}", { status: 429, headers: { "Retry-After": "2" } })
            : json([]);
        }) as unknown as typeof fetch,
      },
    );
    await client.balances();
    expect(waits).toEqual([1000]);
  });

  it("reports an error with the API's message", async () => {
    const client = createRevolutXClient(
      { apiKey: "k", privateKey },
      {
        fetchImpl: (async () =>
          json({ message: "Invalid signature" }, { status: 401 })) as unknown as typeof fetch,
      },
    );
    await expect(client.balances()).rejects.toThrow(/401: Invalid signature/);
  });

  it("walks history in 30-day windows, follows cursors and drops repeats", async () => {
    const DAY = 86_400_000;
    const start = 0;
    const end = 45 * DAY;
    const requests: URLSearchParams[] = [];
    const client = createRevolutXClient(
      { apiKey: "k", privateKey },
      {
        now: () => end,
        sleep: async () => {},
        fetchImpl: (async (url: string) => {
          const params = new URL(url).searchParams;
          requests.push(params);
          const windowStart = Number(params.get("start_date"));
          if (windowStart === 0 && !params.get("cursor")) {
            return json({ data: [tx("a", DAY)], metadata: { next_cursor: "page2" } });
          }
          if (params.get("cursor") === "page2") {
            return json({ data: [tx("b", 2 * DAY)], metadata: { next_cursor: "" } });
          }
          // Second window repeats "b" at its edge and adds "c".
          return json({ data: [tx("b", 2 * DAY), tx("c", 40 * DAY)], metadata: {} });
        }) as unknown as typeof fetch,
      },
    );

    const all = await client.transactionsSince(start);
    expect(all.map((t) => t.id)).toEqual(["a", "b", "c"]);
    expect(requests.map((p) => [p.get("start_date"), p.get("end_date"), p.get("cursor")])).toEqual([
      ["0", String(30 * DAY), null],
      ["0", String(30 * DAY), "page2"],
      [String(30 * DAY), String(end), null],
    ]);
  });
});
