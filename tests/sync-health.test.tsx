import Database from "better-sqlite3";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SyncProblemsBanner } from "@/components/SyncProblemsBanner";
import { migrate } from "@/lib/db/migrate";
import { syncProblems } from "@/lib/sync/health";

const ENV = {
  IBKR_FLEX_TOKEN: "t",
  IBKR_FLEX_QUERY_ID: "q",
  REVOLUTX_API_KEY: "k",
  REVOLUTX_PRIVATE_KEY_PATH: "/key.pem",
};
const NOW = new Date("2026-12-21T10:00:00Z");

describe("syncProblems", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
  });

  afterEach(() => db.close());

  function record(source: string, startedAt: string, ok: boolean, opts: { dryRun?: boolean; error?: string } = {}) {
    db.prepare(
      `INSERT INTO sync_runs (id, source, started_at, ok, dry_run, error) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(crypto.randomUUID(), source, startedAt, ok ? 1 : 0, opts.dryRun ? 1 : 0, opts.error ?? null);
  }

  it("is quiet when syncs are fresh, never ran, or are not set up", () => {
    record("ibkr", "2026-12-21T05:00:00Z", true);
    expect(syncProblems(db, { env: ENV, now: NOW })).toEqual([]);
    record("revolutx", "2026-12-21T05:00:00Z", false, { error: "boom" });
    expect(syncProblems(db, { env: { IBKR_FLEX_TOKEN: "t", IBKR_FLEX_QUERY_ID: "q" }, now: NOW })).toEqual([]);
  });

  it("reports the latest real run failing, ignoring previews", () => {
    record("revolutx", "2026-12-20T05:00:00Z", true);
    record("revolutx", "2026-12-21T05:00:00Z", false, { error: "HTTP 401: Invalid signature" });
    record("revolutx", "2026-12-21T06:00:00Z", true, { dryRun: true });
    expect(syncProblems(db, { env: ENV, now: NOW })).toEqual([
      {
        source: "revolutx",
        label: "Revolut X",
        kind: "failed",
        error: "HTTP 401: Invalid signature",
        lastSuccessAt: "2026-12-20T05:00:00Z",
        failedAt: "2026-12-21T05:00:00Z",
      },
    ]);
  });

  it("clears once a later sync succeeds, and flags one that is overdue", () => {
    record("ibkr", "2026-12-20T05:00:00Z", false, { error: "Token has expired." });
    record("ibkr", "2026-12-20T07:00:00Z", true);
    expect(syncProblems(db, { env: ENV, now: NOW })).toEqual([]);
    expect(syncProblems(db, { env: ENV, now: new Date("2026-12-22T20:00:00Z") })).toEqual([
      expect.objectContaining({ source: "ibkr", kind: "stale", lastSuccessAt: "2026-12-20T07:00:00Z" }),
    ]);
  });
});

describe("SyncProblemsBanner", () => {
  it("renders nothing without problems", () => {
    expect(renderToStaticMarkup(<SyncProblemsBanner problems={[]} />)).toBe("");
  });

  it("names the broker, the error and links to broker sync", () => {
    const html = renderToStaticMarkup(
      <SyncProblemsBanner
        problems={[
          {
            source: "ibkr",
            label: "Interactive Brokers",
            kind: "failed",
            error: "IBKR Flex: Token has expired.",
            lastSuccessAt: null,
            failedAt: "2026-12-21T05:00:00Z",
          },
        ]}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Interactive Brokers");
    expect(html).toContain("IBKR Flex: Token has expired.");
    expect(html).toContain("Last good sync: never");
    expect(html).toContain('href="/import"');
  });
});
