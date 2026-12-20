import type Database from "better-sqlite3";

import { addLot, createHolding } from "@/lib/holdings-repo";
import { fifoFxFromDb } from "@/lib/import/fifo-fx";
import {
  parseRevolutXCsv,
  type ParseResult,
  type RevolutXTradeRow,
} from "@/lib/revolutx/parse";

/** A lot stored by an earlier import that this statement's sells have used up. */
export type RevolutXClosedLot = {
  externalTradeId: string;
  symbol: string;
  quantity: number;
};

/**
 * What importing this statement would change. A Revolut X statement carries
 * the whole history up to its end date, so importing a newer one is a
 * reconciliation, not just an append: lots it opens are inserted, lots an
 * earlier import stored and that have since been partly sold shrink, and
 * lots that have been fully sold are deleted.
 */
export type RevolutXImportPreview = {
  toInsert: RevolutXTradeRow[];
  /** Stored lots whose open quantity is now lower; the row is the new state. */
  toUpdate: Array<RevolutXTradeRow & { storedQuantity: number }>;
  toClose: RevolutXClosedLot[];
  /** Stored lots this statement leaves exactly as they are. */
  duplicates: RevolutXTradeRow[];
  errors: ParseResult["errors"];
};

type StoredLot = { quantity: number; fees: number; symbol: string };

const QTY_EPS = 1e-10;

function storedLot(
  db: Database.Database,
  externalTradeId: string,
): StoredLot | undefined {
  return db
    .prepare(
      `SELECT l.quantity, l.fees, h.symbol
       FROM lots l JOIN holdings h ON h.id = l.holding_id
       WHERE l.external_trade_id = ?`,
    )
    .get(externalTradeId) as StoredLot | undefined;
}

export function previewRevolutXImport(
  db: Database.Database,
  csvText: string,
): RevolutXImportPreview {
  const parsed = parseRevolutXCsv(csvText, { fx: fifoFxFromDb(db) });
  const preview: RevolutXImportPreview = {
    toInsert: [],
    toUpdate: [],
    toClose: [],
    duplicates: [],
    errors: parsed.errors,
  };

  for (const row of parsed.rows) {
    const stored = row.externalTradeId
      ? storedLot(db, row.externalTradeId)
      : undefined;
    if (!stored) {
      preview.toInsert.push(row);
    } else if (Math.abs(stored.quantity - row.quantity) > QTY_EPS) {
      preview.toUpdate.push({ ...row, storedQuantity: stored.quantity });
    } else {
      preview.duplicates.push(row);
    }
  }

  for (const id of parsed.closedTradeIds) {
    const stored = storedLot(db, id);
    if (stored) {
      preview.toClose.push({
        externalTradeId: id,
        symbol: stored.symbol,
        quantity: stored.quantity,
      });
    }
  }

  return preview;
}

export function commitRevolutXImport(
  db: Database.Database,
  rows: RevolutXTradeRow[],
  options: {
    importBatchId?: string | null;
    /** Stored lots to delete because the statement shows them fully sold. */
    closedTradeIds?: string[];
  } = {},
): { inserted: number; updated: number; closed: number } {
  return db.transaction(() => {
    let inserted = 0;
    let updated = 0;
    let closed = 0;

    for (const row of rows) {
      if (row.externalTradeId && storedLot(db, row.externalTradeId)) {
        // Fees shrink with the quantity, as FIFO netting prorated them.
        const result = db
          .prepare(
            `UPDATE lots SET quantity = ?, fees = ?
             WHERE external_trade_id = ? AND (ABS(quantity - ?) > ? OR ABS(fees - ?) > ?)`,
          )
          .run(
            row.quantity,
            row.fees,
            row.externalTradeId,
            row.quantity,
            QTY_EPS,
            row.fees,
            QTY_EPS,
          );
        updated += result.changes;
        continue;
      }

      const symbol = row.symbol.trim().toUpperCase();
      const existing = db
        .prepare(
          `SELECT id FROM holdings
           WHERE type = 'crypto' AND UPPER(symbol) = ?
           ORDER BY id LIMIT 1`,
        )
        .get(symbol) as { id: string } | undefined;
      const holdingId =
        existing?.id ??
        createHolding(db, {
          type: "crypto",
          symbol,
          name: symbol,
          quoteCurrency: row.costCurrency,
        }).id;

      addLot(db, holdingId, {
        quantity: row.quantity,
        costPerUnit: row.costPerUnit,
        costCurrency: row.costCurrency,
        purchasedAt: row.purchasedAt,
        fees: row.fees,
        externalTradeId: row.externalTradeId,
        importBatchId: options.importBatchId,
      });
      inserted += 1;
    }

    for (const id of options.closedTradeIds ?? []) {
      // Only ever a Revolut X lot: ids from the client are not trusted to
      // stay inside this importer's own namespace otherwise.
      if (!id.startsWith("revolutx:")) continue;
      closed += db
        .prepare("DELETE FROM lots WHERE external_trade_id = ?")
        .run(id).changes;
    }

    return { inserted, updated, closed };
  })();
}
