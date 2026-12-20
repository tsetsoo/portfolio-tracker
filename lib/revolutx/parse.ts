import { createHash } from "node:crypto";

import Papa from "papaparse";

import {
  netFillsFifo,
  type FifoFxLookup,
  type LotFill,
  type LotRow,
} from "@/lib/import/fifo-net";

/**
 * Revolut X account statement (Revolut X → Profile → Account statement →
 * CSV). One row per event, with these columns:
 *
 *   Symbol, Type, Quantity, Price, Value, Fees, Date
 *
 * Money columns carry their currency inline ("€2062.34", "$79818.88",
 * "12.50 BGN"), and the date looks like "26 Oct 2026, 18:35:18". There is
 * no trade id, so ids are derived from the row's own fields.
 *
 * Types seen: "Buy - Revolut X" (exchange buys), "Sell", "Learn reward"
 * (free coins from Revolut Learn), and fiat rows (Symbol EUR/USD with Type
 * "Other" for deposits, or "Buy"/"Sell" for a currency conversion). Buys
 * become lots; rewards become zero-cost lots so later sells of them net
 * cleanly; sells, withdrawals and sends are FIFO-netted; fiat rows are
 * skipped. Any other crypto row (an incoming transfer has no cost) is
 * reported as a warning, because leaving it out puts the holding off.
 */

export type RevolutXTradeRow = LotRow;

export type ParseRevolutXOptions = {
  fx?: FifoFxLookup | null;
};

export type ParseResult = {
  /** Lots still open after FIFO netting, each under its buy's id. */
  rows: RevolutXTradeRow[];
  errors: Array<{ line: number; message: string }>;
  /**
   * Ids of buys in this file that its sells used up entirely. A lot stored
   * under one of these by an earlier import has since been sold.
   */
  closedTradeIds: string[];
};

const REQUIRED_HEADERS = ["symbol", "type", "quantity", "price", "value", "fees", "date"];

const CURRENCY_SIGNS: Record<string, string> = {
  "€": "EUR",
  $: "USD",
  "£": "GBP",
};

const FIAT = new Set(Intl.supportedValuesOf("currency"));

const MONTHS: Record<string, string> = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

export type Money = { amount: number; currency: string };

/** "€2,062.34", "$79818.88", "12.50 BGN", "BGN 12.50", "-€0.35"; null when blank. */
export function parseMoney(value: unknown): Money | null {
  const text = String(value ?? "").trim();
  if (text === "") return null;

  const compact = text.replace(/[\s\u00a0]/g, "").replace(/,/g, "");
  let match = compact.match(/^(-?)([€$£])(-?)(\d+(?:\.\d+)?)$/);
  if (match) {
    const negative = match[1] === "-" || match[3] === "-";
    const amount = Number(match[4]) * (negative ? -1 : 1);
    return { amount, currency: CURRENCY_SIGNS[match[2]!]! };
  }
  match = compact.match(/^(-?\d+(?:\.\d+)?)([A-Za-z]{3})$/);
  if (match) {
    return { amount: Number(match[1]), currency: match[2]!.toUpperCase() };
  }
  match = compact.match(/^([A-Za-z]{3})(-?\d+(?:\.\d+)?)$/);
  if (match) {
    return { amount: Number(match[2]), currency: match[1]!.toUpperCase() };
  }
  throw new Error(`Invalid amount: ${text}`);
}

/**
 * "26 Oct 2026, 18:35:18" → { date: "2026-10-26", sortKey: "2026-10-26T18:35:18" }.
 * ISO dates pass through. The statement gives no timezone; the time is
 * used as written.
 */
export function parseRevolutXDate(value: unknown): {
  date: string;
  sortKey: string;
} {
  const text = String(value ?? "").trim();
  if (text === "") throw new Error("Missing date");

  const match = text.match(
    /^(\d{1,2})\s+([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{4}),?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?$/,
  );
  if (match) {
    const month = MONTHS[match[2]!.toLowerCase()];
    if (!month) throw new Error(`Invalid date: ${text}`);
    const date = `${match[3]}-${month}-${match[1]!.padStart(2, "0")}`;
    const time = `${match[4]!.padStart(2, "0")}:${match[5]}:${match[6] ?? "00"}`;
    return { date, sortKey: `${date}T${time}` };
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    return { date: text.slice(0, 10), sortKey: text.replace(" ", "T") };
  }
  throw new Error(`Invalid date: ${text}`);
}

function parseQuantity(value: unknown): number {
  const text = String(value ?? "").trim().replace(/,/g, "");
  if (text === "") throw new Error("Missing quantity");
  const quantity = Number(text);
  if (!Number.isFinite(quantity)) throw new Error(`Invalid quantity: ${text}`);
  return Math.abs(quantity);
}

type RowKind = "buy" | "sell" | "withdrawal" | "reward" | "unknown";

function rowKind(type: string): RowKind {
  const t = type.trim().toLowerCase();
  if (t.startsWith("buy")) return "buy";
  if (t.startsWith("sell")) return "sell";
  if (t.includes("withdraw") || t.startsWith("send") || t.includes("transfer out")) {
    return "withdrawal";
  }
  if (t.includes("reward") || t.includes("staking")) return "reward";
  return "unknown";
}

export function isRevolutXStatement(fields: string[]): boolean {
  const normalized = fields.map((field) => field.trim().toLowerCase());
  return REQUIRED_HEADERS.every((header) => normalized.includes(header));
}

export function parseRevolutXCsv(
  csvText: string,
  options: ParseRevolutXOptions = {},
): ParseResult {
  const trimmed = csvText.replace(/^\uFEFF/, "").trim();
  if (trimmed === "") {
    return {
      rows: [],
      errors: [{ line: 1, message: "Empty CSV" }],
      closedTradeIds: [],
    };
  }

  const parsed = Papa.parse<Record<string, string>>(trimmed, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (header) => header.trim().toLowerCase(),
  });
  const errors: ParseResult["errors"] = parsed.errors.map((err) => ({
    line: (err.row ?? 0) + 2,
    message: `Invalid CSV row: ${err.message}`,
  }));

  if (!isRevolutXStatement(parsed.meta.fields ?? [])) {
    return {
      rows: [],
      errors: [
        ...errors,
        {
          line: 1,
          message:
            "Unrecognized Revolut X CSV (expected Symbol, Type, Quantity, Price, Value, Fees, Date)",
        },
      ],
      closedTradeIds: [],
    };
  }

  // Zero-cost reward lots still need a currency; the portfolio base keeps
  // them from looking like a mixed-currency position.
  const rewardCurrency = options.fx?.baseCurrency ?? "EUR";
  const fills: LotFill[] = [];
  // Identical rows (same symbol, amounts and second) are separate events;
  // numbering repeats keeps their ids distinct and stable across re-exports.
  const seenMaterial = new Map<string, number>();
  const buyIds: string[] = [];

  parsed.data.forEach((record, index) => {
    const line = index + 2;
    const symbol = String(record.symbol ?? "").trim().toUpperCase();
    const type = String(record.type ?? "").trim();

    try {
      if (symbol === "") throw new Error("Missing symbol");
      if (FIAT.has(symbol)) {
        errors.push({
          line,
          message: `Skipped fiat row (${symbol} ${type || "unknown"})`,
        });
        return;
      }

      const kind = rowKind(type);
      if (kind === "unknown") {
        errors.push({
          line,
          message: `Unrecognized Revolut X type "${type || "blank"}" for ${symbol}: not imported, so this holding may be off`,
        });
        return;
      }

      const { date, sortKey } = parseRevolutXDate(record.date);
      const quantity = parseQuantity(record.quantity);
      if (quantity <= 0) {
        errors.push({ line, message: `Skipped zero quantity (${symbol})` });
        return;
      }

      const value = parseMoney(record.value);
      const price = parseMoney(record.price);
      // Ids come from parsed values, not cell text, so a cosmetic change in
      // a later export ("€50,000.00" vs "€50000.00", a renamed "Buy - Revolut
      // X") cannot make an already imported trade look new.
      const amount = value ?? price;
      const material = [
        symbol,
        kind,
        quantity,
        amount ? `${amount.amount}${amount.currency}` : "",
        sortKey,
      ].join("|");
      const occurrence = (seenMaterial.get(material) ?? 0) + 1;
      seenMaterial.set(material, occurrence);
      const hash = createHash("sha1")
        .update(occurrence === 1 ? material : `${material}#${occurrence}`)
        .digest("hex")
        .slice(0, 16);
      const externalTradeId = `revolutx:${hash}`;
      const meta = { line, order: index, sortKey };

      if (kind === "sell" || kind === "withdrawal") {
        fills.push({
          ...meta,
          side: "SELL",
          disposition: kind === "withdrawal" ? "withdrawal" : "sell",
          row: {
            symbol,
            quantity,
            costPerUnit: 0,
            costCurrency: rewardCurrency,
            purchasedAt: date,
            fees: 0,
            externalTradeId,
          },
        });
        return;
      }

      if (kind === "reward") {
        fills.push({
          ...meta,
          side: "BUY",
          row: {
            symbol,
            quantity,
            costPerUnit: 0,
            costCurrency: rewardCurrency,
            purchasedAt: date,
            fees: 0,
            externalTradeId,
          },
        });
        buyIds.push(externalTradeId);
        return;
      }

      // Value is quantity × price before fees, at full precision; Price is
      // rounded to cents, which is far off for sub-euro coins. Prefer Value.
      const cost =
        value && value.amount > 0
          ? { perUnit: value.amount / quantity, currency: value.currency }
          : price && price.amount > 0
            ? { perUnit: price.amount, currency: price.currency }
            : null;
      if (!cost) throw new Error(`Missing price for ${symbol} buy`);

      let fees = 0;
      const fee = parseMoney(record.fees);
      if (fee && fee.amount !== 0) {
        if (fee.currency === cost.currency) {
          fees = Math.abs(fee.amount);
        } else {
          errors.push({
            line,
            message: `Fee in ${fee.currency} not added to a ${cost.currency} cost (${symbol})`,
          });
        }
      }

      fills.push({
        ...meta,
        side: "BUY",
        row: {
          symbol,
          quantity,
          costPerUnit: cost.perUnit,
          costCurrency: cost.currency,
          purchasedAt: date,
          fees,
          externalTradeId,
        },
      });
      // Only once the lot is really in the fills: a row that failed to parse
      // must not count as "sold", or reconciling would delete its stored lot.
      buyIds.push(externalTradeId);
    } catch (error) {
      errors.push({
        line,
        message: error instanceof Error ? error.message : "Invalid row",
      });
    }
  });

  const netted = netFillsFifo(fills, options.fx);
  const open = new Set(netted.rows.map((row) => row.externalTradeId));
  return {
    rows: netted.rows,
    errors: [...errors, ...netted.errors],
    closedTradeIds: buyIds.filter((id) => !open.has(id)),
  };
}
