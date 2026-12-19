import crypto from "node:crypto";
import type Database from "better-sqlite3";

import type {
  AlertDirection,
  AlertKind,
  AlertUpdate,
  NewAlert,
  PriceAlert,
} from "@/lib/alerts/types";
import type { AssetClass } from "@/lib/quotes/types";

const DEFAULT_COOLDOWN_MINUTES = 1440;

type AlertRow = {
  id: string;
  symbol: string;
  asset_class: AssetClass;
  kind: AlertKind;
  direction: AlertDirection;
  target_price: number | null;
  percent: number | null;
  anchor_price: number | null;
  anchor_at: string | null;
  currency: string;
  label: string | null;
  enabled: number;
  cooldown_minutes: number;
  last_fired_at: string | null;
  last_checked_at: string | null;
  last_price: number | null;
  last_error: string | null;
  created_at: string;
};

const SELECT_COLUMNS = `
  id, symbol, asset_class, kind, direction, target_price, percent,
  anchor_price, anchor_at, currency, label, enabled, cooldown_minutes,
  last_fired_at, last_checked_at, last_price, last_error, created_at
`;

function mapAlert(row: AlertRow): PriceAlert {
  return {
    id: row.id,
    symbol: row.symbol,
    assetClass: row.asset_class,
    kind: row.kind,
    direction: row.direction,
    targetPrice: row.target_price,
    percent: row.percent,
    anchorPrice: row.anchor_price,
    anchorAt: row.anchor_at,
    currency: row.currency,
    label: row.label,
    enabled: row.enabled === 1,
    cooldownMinutes: row.cooldown_minutes,
    lastFiredAt: row.last_fired_at,
    lastCheckedAt: row.last_checked_at,
    lastPrice: row.last_price,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

export function createAlert(
  db: Database.Database,
  input: NewAlert,
): PriceAlert {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  db.prepare(
    `INSERT INTO price_alerts
       (id, symbol, asset_class, kind, direction, target_price, percent,
        anchor_price, anchor_at, currency, label, enabled, cooldown_minutes,
        created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(
    id,
    input.symbol.trim().toUpperCase(),
    input.assetClass,
    input.kind,
    input.direction,
    input.targetPrice ?? null,
    input.percent ?? null,
    input.anchorPrice,
    createdAt,
    input.currency.trim().toUpperCase(),
    input.label?.trim() || null,
    input.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES,
    createdAt,
  );

  const created = getAlert(db, id);
  if (!created) throw new Error("Alert insert did not persist");
  return created;
}

export function getAlert(
  db: Database.Database,
  id: string,
): PriceAlert | null {
  const row = db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM price_alerts WHERE id = ?`)
    .get(id) as AlertRow | undefined;
  return row ? mapAlert(row) : null;
}

export function listAlerts(db: Database.Database): PriceAlert[] {
  const rows = db
    .prepare(
      `SELECT ${SELECT_COLUMNS} FROM price_alerts
       ORDER BY symbol, created_at`,
    )
    .all() as AlertRow[];
  return rows.map(mapAlert);
}

export function listArmedAlerts(db: Database.Database): PriceAlert[] {
  const rows = db
    .prepare(
      `SELECT ${SELECT_COLUMNS} FROM price_alerts
       WHERE enabled = 1
       ORDER BY symbol, created_at`,
    )
    .all() as AlertRow[];
  return rows.map(mapAlert);
}

/**
 * Enabling clears any stale last_error: it was recorded on some prior pass
 * (possibly while the alert was disabled), and the UI shows a non-null
 * last_error as an enabled alert's current status — leaving it in place
 * would keep displaying that stale error as "current" until the next
 * successful check, which never happens if Telegram is unconfigured.
 * Disabling deliberately leaves last_error alone: the UI shows
 * "Disabled — <error>" for a disabled alert carrying one, which is useful
 * (it's why the alert got disabled) and does not claim to be current.
 */
export function setAlertEnabled(
  db: Database.Database,
  id: string,
  enabled: boolean,
): void {
  db.prepare(
    `UPDATE price_alerts
        SET enabled = ?,
            last_error = CASE WHEN ? THEN NULL ELSE last_error END
      WHERE id = ?`,
  ).run(enabled ? 1 : 0, enabled ? 1 : 0, id);
}

/**
 * Rewrites an alert's condition, cooldown and label. Symbol, asset class and
 * currency are fixed: changing any of them makes a different alert, so that
 * stays delete-and-recreate.
 *
 * When the condition itself changes (kind, direction, target or percent),
 * last_fired_at and last_error are cleared: the cooldown and any error
 * belonged to the old condition, and the new one should be checked on
 * the very next pass. A cooldown- or label-only edit leaves both alone.
 *
 * newAnchorPrice re-anchors (percent baseline); null keeps the current one.
 * The SQL CHECK still guards the kind/direction/field pairing.
 */
export function updateAlert(
  db: Database.Database,
  id: string,
  patch: AlertUpdate,
): PriceAlert {
  const current = getAlert(db, id);
  if (!current) throw new Error("Alert not found");

  const targetPrice =
    patch.kind === "threshold" ? (patch.targetPrice ?? null) : null;
  const percent = patch.kind === "percent_move" ? (patch.percent ?? null) : null;
  const conditionChanged =
    patch.kind !== current.kind ||
    patch.direction !== current.direction ||
    targetPrice !== current.targetPrice ||
    percent !== current.percent ||
    (patch.newAnchorPrice != null && patch.newAnchorPrice > 0);

  const newAnchorPrice =
    patch.newAnchorPrice != null && patch.newAnchorPrice > 0
      ? patch.newAnchorPrice
      : null;
  const now = new Date().toISOString();

  db.prepare(
    `UPDATE price_alerts
        SET kind = ?,
            direction = ?,
            target_price = ?,
            percent = ?,
            anchor_price = COALESCE(?, anchor_price),
            anchor_at = COALESCE(?, anchor_at),
            label = ?,
            cooldown_minutes = ?,
            last_fired_at = CASE WHEN ? THEN NULL ELSE last_fired_at END,
            last_error = CASE WHEN ? THEN NULL ELSE last_error END
      WHERE id = ?`,
  ).run(
    patch.kind,
    patch.direction,
    targetPrice,
    percent,
    newAnchorPrice,
    newAnchorPrice === null ? null : now,
    patch.label?.trim() || null,
    patch.cooldownMinutes ?? current.cooldownMinutes,
    conditionChanged ? 1 : 0,
    conditionChanged ? 1 : 0,
    id,
  );

  const updated = getAlert(db, id);
  if (!updated) throw new Error("Alert update did not persist");
  return updated;
}

export function deleteAlert(db: Database.Database, id: string): void {
  db.prepare("DELETE FROM price_alerts WHERE id = ?").run(id);
}

/**
 * The fields a pass's verdict depends on. A pass reads its alerts once and
 * then waits on quote fetches and the Telegram send, so the alert can be
 * edited in the meantime; writing that pass's verdict onto the edited alert
 * would put the new condition in a cooldown it never earned and overwrite a
 * baseline the user just chose.
 */
export type EvaluatedCondition = Pick<
  PriceAlert,
  "kind" | "direction" | "targetPrice" | "percent" | "anchorPrice"
>;

const SAME_CONDITION = `kind = ? AND direction = ? AND target_price IS ?
  AND percent IS ? AND anchor_price IS ?`;

function conditionParams(c: EvaluatedCondition) {
  return [c.kind, c.direction, c.targetPrice, c.percent, c.anchorPrice];
}

/** True while the alert still exists with the condition a pass evaluated. */
export function hasCondition(
  db: Database.Database,
  id: string,
  evaluated: EvaluatedCondition,
): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM price_alerts WHERE id = ? AND ${SAME_CONDITION}`)
      .get(id, ...conditionParams(evaluated)) !== undefined
  );
}

/**
 * The check time and price are facts whatever the condition, so they are
 * always written. The error is the old condition's verdict: when `evaluated`
 * is given and no longer matches, the error is left as the edit set it.
 */
export function recordCheck(
  db: Database.Database,
  id: string,
  check: { checkedAt: string; price: number | null; error: string | null },
  evaluated?: EvaluatedCondition,
): void {
  if (!evaluated) {
    db.prepare(
      `UPDATE price_alerts
          SET last_checked_at = ?,
              last_price = COALESCE(?, last_price),
              last_error = ?
        WHERE id = ?`,
    ).run(check.checkedAt, check.price, check.error, id);
    return;
  }
  db.prepare(
    `UPDATE price_alerts
        SET last_checked_at = ?,
            last_price = COALESCE(?, last_price),
            last_error = CASE WHEN ${SAME_CONDITION} THEN ? ELSE last_error END
      WHERE id = ?`,
  ).run(
    check.checkedAt,
    check.price,
    ...conditionParams(evaluated),
    check.error,
    id,
  );
}

/**
 * newAnchorPrice re-anchors a percent alert; null leaves the anchor alone.
 * A non-positive value is never a usable anchor — it would satisfy the
 * anchor_price IS NOT NULL check but strand the alert on "missing-anchor"
 * forever with no edit action to recover it — so it is treated the same as
 * null: the existing anchor is left in place. Defence in depth: run.ts
 * already refuses to evaluate a non-positive quote price before it gets
 * this far.
 */
export function recordFire(
  db: Database.Database,
  id: string,
  fire: { firedAt: string; price: number; newAnchorPrice: number | null },
  evaluated?: EvaluatedCondition,
): void {
  const newAnchorPrice =
    fire.newAnchorPrice != null && fire.newAnchorPrice > 0
      ? fire.newAnchorPrice
      : null;

  db.prepare(
    `UPDATE price_alerts
        SET last_fired_at = ?,
            last_checked_at = ?,
            last_price = ?,
            last_error = NULL,
            anchor_price = COALESCE(?, anchor_price),
            anchor_at = COALESCE(?, anchor_at)
      WHERE id = ?${evaluated ? ` AND ${SAME_CONDITION}` : ""}`,
  ).run(
    fire.firedAt,
    fire.firedAt,
    fire.price,
    newAnchorPrice,
    newAnchorPrice === null ? null : fire.firedAt,
    id,
    ...(evaluated ? conditionParams(evaluated) : []),
  );
}
