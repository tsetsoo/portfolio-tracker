import type Database from "better-sqlite3";

import { commitBinanceImport } from "@/lib/binance/commit";
import type { BinanceTradeRow } from "@/lib/binance/parse";
import { commitCryptoComImport } from "@/lib/cryptocom/commit";
import type { CryptoComTradeRow } from "@/lib/cryptocom/parse";
import { commitIbkrImport } from "@/lib/ibkr/commit";
import type { IbkrTradeRow } from "@/lib/ibkr/parse";
import {
  createImportBatch,
  type ImportBroker,
  updateImportBatchSummary,
} from "@/lib/import/batches";
import { commitRevolutXImport } from "@/lib/revolutx/commit";
import type { RevolutXTradeRow } from "@/lib/revolutx/parse";
import type { ExchangeWithdrawalRow } from "@/lib/wallets/types";

export type CommitImportMeta = {
  name: string;
  broker: ImportBroker;
  sourceDetail?: string | null;
  fileNames?: string[];
  duplicates?: number;
  closedCount?: number;
  skippedCount?: number;
  notes?: string[];
  /** Crypto.com App CSV text — used to persist withdrawal tx hashes. */
  csvText?: string;
  withdrawals?: ExchangeWithdrawalRow[];
  /** Binance withdraw import: replace open lots for these symbols. */
  replaceSymbols?: string[];
  /** Revolut X: stored lots the statement shows fully sold. */
  closedTradeIds?: string[];
};

type TradeRow =
  | IbkrTradeRow
  | BinanceTradeRow
  | CryptoComTradeRow
  | RevolutXTradeRow;

export type CommitImportResult = {
  inserted: number;
  batchId: string;
  /** Revolut X reconciliation: stored lots shrunk / deleted. */
  updated?: number;
  closed?: number;
};

function symbolsTouched(rows: TradeRow[]): string[] {
  return [
    ...new Set(
      rows.map((row) => row.symbol.trim().toUpperCase()).filter(Boolean),
    ),
  ].sort();
}

export function commitImportWithBatch(
  db: Database.Database,
  rows: TradeRow[],
  meta: CommitImportMeta,
): CommitImportResult {
  const name = meta.name.trim();
  if (!name) throw new Error("Import name is required");

  return db.transaction(() => {
    const batch = createImportBatch(db, {
      name,
      broker: meta.broker,
      sourceDetail: meta.sourceDetail ?? null,
      fileNames: meta.fileNames ?? [],
    });

    const options = { importBatchId: batch.id };
    let inserted = 0;
    let updated: number | undefined;
    let closed: number | undefined;
    switch (meta.broker) {
      case "ibkr":
        inserted = commitIbkrImport(db, rows as IbkrTradeRow[], options)
          .inserted;
        break;
      case "binance":
        inserted = commitBinanceImport(db, rows as BinanceTradeRow[], {
          ...options,
          withdrawals: meta.withdrawals,
          replaceSymbols: meta.replaceSymbols,
        }).inserted;
        break;
      case "cryptocom":
        inserted = commitCryptoComImport(db, rows as CryptoComTradeRow[], {
          ...options,
          csvText: meta.csvText,
          withdrawals: meta.withdrawals,
        }).inserted;
        break;
      case "revolutx":
        ({ inserted, updated, closed } = commitRevolutXImport(
          db,
          rows as RevolutXTradeRow[],
          { ...options, closedTradeIds: meta.closedTradeIds },
        ));
        break;
    }

    updateImportBatchSummary(db, batch.id, {
      lotsInserted: inserted,
      duplicates: meta.duplicates ?? 0,
      closedCount: meta.closedCount ?? 0,
      skippedCount: meta.skippedCount ?? 0,
      symbolsTouched: symbolsTouched(rows),
      notes: meta.notes ?? [],
    });

    return { inserted, batchId: batch.id, updated, closed };
  })();
}
