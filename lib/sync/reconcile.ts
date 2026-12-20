import type Database from "better-sqlite3";

import { addLot, createHolding } from "@/lib/holdings-repo";
import {
  createImportBatch,
  type ImportBroker,
  suggestImportBatchName,
  updateImportBatchSummary,
} from "@/lib/import/batches";
import type { LotRow } from "@/lib/import/fifo-net";

/**
 * Makes the lots a broker owns match what its API says is open now. A sync
 * source is the whole truth for its broker: lots it returns are inserted or
 * corrected, and lots the broker owned before (by an earlier sync, or by a
 * CSV import into the same broker) that it no longer returns are removed.
 * Lots entered by hand or imported from other brokers are never touched.
 */

export type SyncSource = {
  broker: ImportBroker;
  holdingType: "equity" | "crypto";
  /** Prefix of the external ids this broker's lots carry, if any. */
  idPrefix: string;
  /**
   * Also own every lot of this holding type that has a broker trade id.
   * True for IBKR, the only source of equity imports: its CSV lots carry
   * IBKR's own trade ids and may have lost their batch (a deleted Past
   * imports row), yet they are still IBKR's and must not be counted twice.
   */
  ownsAnyTradeId?: boolean;
};

export type ReconcilePlan = {
  insert: LotRow[];
  update: Array<LotRow & { lotId: string }>;
  remove: Array<{ lotId: string; symbol: string; quantity: number }>;
  unchanged: number;
};

type OwnedLot = {
  id: string;
  external_trade_id: string | null;
  quantity: number;
  cost_per_unit: number;
  cost_currency: string;
  purchased_at: string;
  fees: number;
  symbol: string;
};

const EPS = 1e-10;

function ownedLots(db: Database.Database, source: SyncSource): OwnedLot[] {
  return db
    .prepare(
      `SELECT l.id, l.external_trade_id, l.quantity, l.cost_per_unit,
              l.cost_currency, l.purchased_at, l.fees, UPPER(h.symbol) AS symbol
       FROM lots l
       JOIN holdings h ON h.id = l.holding_id
       LEFT JOIN import_batches b ON b.id = l.import_batch_id
       WHERE h.type = ?
         AND (l.external_trade_id LIKE ? OR b.broker = ?
              OR (? = 1 AND l.external_trade_id IS NOT NULL))`,
    )
    .all(
      source.holdingType,
      `${source.idPrefix}%`,
      source.broker,
      source.ownsAnyTradeId ? 1 : 0,
    ) as OwnedLot[];
}

export function planReconcile(
  db: Database.Database,
  source: SyncSource,
  rows: LotRow[],
  /** Symbols the broker still holds but could not describe: left as stored. */
  keepSymbols: string[] = [],
): ReconcilePlan {
  const keep = new Set(keepSymbols.map((symbol) => symbol.toUpperCase()));
  const owned = ownedLots(db, source).filter((lot) => !keep.has(lot.symbol));
  const byId = new Map(
    owned
      .filter((lot) => lot.external_trade_id)
      .map((lot) => [lot.external_trade_id!, lot]),
  );
  const kept = new Set<string>();
  const plan: ReconcilePlan = { insert: [], update: [], remove: [], unchanged: 0 };

  for (const row of rows) {
    if (keep.has(row.symbol.toUpperCase())) continue;
    const stored = row.externalTradeId ? byId.get(row.externalTradeId) : undefined;
    if (!stored || stored.symbol !== row.symbol.toUpperCase()) {
      plan.insert.push(row);
      continue;
    }
    kept.add(stored.id);
    const same =
      Math.abs(stored.quantity - row.quantity) <= EPS &&
      Math.abs(stored.cost_per_unit - row.costPerUnit) <= EPS &&
      Math.abs(stored.fees - row.fees) <= EPS &&
      stored.cost_currency === row.costCurrency &&
      stored.purchased_at === row.purchasedAt;
    if (same) plan.unchanged += 1;
    else plan.update.push({ ...row, lotId: stored.id });
  }

  for (const lot of owned) {
    if (!kept.has(lot.id)) {
      plan.remove.push({ lotId: lot.id, symbol: lot.symbol, quantity: lot.quantity });
    }
  }
  return plan;
}

export function planHasChanges(plan: ReconcilePlan): boolean {
  return plan.insert.length + plan.update.length + plan.remove.length > 0;
}

export type ReconcileResult = {
  inserted: number;
  updated: number;
  removed: number;
  unchanged: number;
  batchId: string | null;
};

/**
 * Applies a plan in one transaction. A batch is recorded only when
 * something changes, so a quiet daily sync leaves Past imports alone.
 */
export function applyReconcile(
  db: Database.Database,
  source: SyncSource,
  plan: ReconcilePlan,
  meta: { notes?: string[]; now?: Date } = {},
): ReconcileResult {
  if (!planHasChanges(plan)) {
    return { inserted: 0, updated: 0, removed: 0, unchanged: plan.unchanged, batchId: null };
  }

  return db.transaction(() => {
    const batch = createImportBatch(db, {
      name: `${suggestImportBatchName(source.broker, meta.now ?? new Date())} (auto sync)`,
      broker: source.broker,
      sourceDetail: "api",
      fileNames: [],
    });

    // A holding whose last lot goes stays, with its notes, as after a CSV
    // import that closes a position.
    for (const lot of plan.remove) {
      db.prepare("DELETE FROM lots WHERE id = ?").run(lot.lotId);
    }

    for (const row of plan.update) {
      db.prepare(
        `UPDATE lots
         SET quantity = ?, cost_per_unit = ?, cost_currency = ?,
             purchased_at = ?, fees = ?, import_batch_id = ?
         WHERE id = ?`,
      ).run(
        row.quantity,
        row.costPerUnit,
        row.costCurrency,
        row.purchasedAt,
        row.fees,
        batch.id,
        row.lotId,
      );
    }

    for (const row of plan.insert) {
      const symbol = row.symbol.trim().toUpperCase();
      const existing = db
        .prepare(
          `SELECT id FROM holdings
           WHERE type = ? AND UPPER(symbol) = ?
           ORDER BY id LIMIT 1`,
        )
        .get(source.holdingType, symbol) as { id: string } | undefined;
      const holdingId =
        existing?.id ??
        createHolding(db, {
          type: source.holdingType,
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
        importBatchId: batch.id,
      });
    }

    updateImportBatchSummary(db, batch.id, {
      lotsInserted: plan.insert.length,
      duplicates: plan.unchanged,
      closedCount: plan.remove.length,
      skippedCount: 0,
      symbolsTouched: [
        ...new Set(
          [...plan.insert, ...plan.update, ...plan.remove].map((r) => r.symbol.toUpperCase()),
        ),
      ].sort(),
      notes: [
        ...(plan.update.length > 0 ? [`Updated ${plan.update.length} lot(s)`] : []),
        ...(meta.notes ?? []),
      ],
    });

    return {
      inserted: plan.insert.length,
      updated: plan.update.length,
      removed: plan.remove.length,
      unchanged: plan.unchanged,
      batchId: batch.id,
    };
  })();
}
