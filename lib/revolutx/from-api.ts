import {
  netFillsFifo,
  type FifoFxLookup,
  type LotFill,
  type LotRow,
} from "@/lib/import/fifo-net";
import type { RevolutXBalance, RevolutXTransaction } from "@/lib/revolutx/api";

/**
 * Turns the Revolut X transaction history into open lots, the way the CSV
 * statement import does: buys open lots at what was paid (the fiat leg is
 * net of fees, so the fee is in the cost), rewards open zero-cost lots,
 * sells and sends are FIFO-netted, and stake / un_stake are moves inside
 * the account that leave the holding as it is. Lots are keyed by the
 * transaction's own id, so they stay stable from one sync to the next.
 */

const FIAT = new Set(Intl.supportedValuesOf("currency"));

/** Lot ids from the API; still under "revolutx:" so the overview finds them. */
export const REVOLUTX_API_ID_PREFIX = "revolutx:tx:";

function amount(leg: RevolutXTransaction["source"]): number {
  const value = Math.abs(Number(leg?.amount));
  return Number.isFinite(value) ? value : 0;
}

/** A leg in another account (the main Revolut app) is not on Revolut X. */
function onRevolutX(leg: RevolutXTransaction["source"]): boolean {
  const type = leg?.account?.type;
  return type === undefined || type === "revolut_x";
}

export type LotsFromApiResult = {
  rows: LotRow[];
  errors: Array<{ line: number; message: string }>;
};

export function lotsFromRevolutXTransactions(
  transactions: RevolutXTransaction[],
  options: { fx?: FifoFxLookup | null } = {},
): LotsFromApiResult {
  const rewardCurrency = options.fx?.baseCurrency ?? "EUR";
  const errors: LotsFromApiResult["errors"] = [];
  const fills: LotFill[] = [];

  const sorted = [...transactions]
    .filter((tx) => tx.status === "completed")
    .sort((a, b) => a.created_date - b.created_date || a.id.localeCompare(b.id));

  sorted.forEach((tx, order) => {
    const line = order + 1;
    const at = new Date(tx.created_date).toISOString();
    const base = {
      line,
      order,
      sortKey: at.slice(0, 19),
    };
    const lot = (symbol: string, quantity: number, costPerUnit: number, costCurrency: string): LotRow => ({
      symbol,
      quantity,
      costPerUnit,
      costCurrency,
      purchasedAt: at.slice(0, 10),
      fees: 0,
      externalTradeId: `${REVOLUTX_API_ID_PREFIX}${tx.id}`,
    });
    const src = tx.source;
    const dst = tx.destination;
    const srcCode = src?.currency?.toUpperCase() ?? "";
    const dstCode = dst?.currency?.toUpperCase() ?? "";

    switch (tx.type) {
      case "buy":
      case "sell": {
        // A trade gives one leg and gets the other; whichever leg is crypto
        // is the coin moving. Fiat-for-fiat is a currency conversion.
        const gotCrypto = dst && !FIAT.has(dstCode) && onRevolutX(dst);
        const gaveCrypto = src && !FIAT.has(srcCode) && onRevolutX(src);
        if (gaveCrypto && amount(src) > 0) {
          fills.push({ ...base, side: "SELL", row: lot(srcCode, amount(src), 0, rewardCurrency) });
        }
        if (gotCrypto && amount(dst) > 0) {
          if (src && FIAT.has(srcCode) && amount(src) > 0) {
            fills.push({
              ...base,
              side: "BUY",
              row: lot(dstCode, amount(dst), amount(src) / amount(dst), srcCode),
            });
          } else {
            // Paid in another coin: the cost is not known in money.
            fills.push({ ...base, side: "BUY", row: lot(dstCode, amount(dst), 0, rewardCurrency) });
            errors.push({
              line,
              message: `${dstCode} bought with ${srcCode || "an unknown asset"} on ${at.slice(0, 10)}: cost counted as 0`,
            });
          }
        }
        return;
      }
      case "reward":
      case "receive": {
        if (!dst || FIAT.has(dstCode) || !onRevolutX(dst) || amount(dst) <= 0) return;
        fills.push({ ...base, side: "BUY", row: lot(dstCode, amount(dst), 0, rewardCurrency) });
        if (tx.type === "receive") {
          errors.push({
            line,
            message: `Received ${dstCode} on ${at.slice(0, 10)}: cost unknown, counted as 0`,
          });
        }
        return;
      }
      case "send": {
        if (!src || FIAT.has(srcCode) || !onRevolutX(src) || amount(src) <= 0) return;
        fills.push({
          ...base,
          side: "SELL",
          disposition: "withdrawal",
          row: lot(srcCode, amount(src), 0, rewardCurrency),
        });
        return;
      }
      case "stake":
      case "un_stake":
        return;
      default:
        errors.push({
          line,
          message: `Unrecognized Revolut X transaction type "${tx.type}": not imported, so this holding may be off`,
        });
    }
  });

  const netted = netFillsFifo(fills, options.fx);
  return { rows: netted.rows, errors: [...errors, ...netted.errors] };
}

export type BalanceMismatch = { symbol: string; lots: number; balance: number };

/**
 * Coins whose open lots do not add up to what Revolut X says is held. A
 * mismatch means the history the API gave is not the whole story, and
 * replacing the stored lots with it would put the holding off.
 */
export function compareWithBalances(
  rows: LotRow[],
  balances: RevolutXBalance[],
): BalanceMismatch[] {
  const lots = new Map<string, number>();
  for (const row of rows) {
    lots.set(row.symbol, (lots.get(row.symbol) ?? 0) + row.quantity);
  }
  const held = new Map<string, number>();
  for (const balance of balances) {
    const symbol = balance.currency.toUpperCase();
    if (FIAT.has(symbol)) continue;
    const total = Number(balance.total);
    if (Number.isFinite(total) && total > 0) held.set(symbol, total);
  }

  const mismatches: BalanceMismatch[] = [];
  for (const symbol of new Set([...lots.keys(), ...held.keys()])) {
    const fromLots = lots.get(symbol) ?? 0;
    const balance = held.get(symbol) ?? 0;
    // Half a percent, or dust, covers rounding in the API's net amounts.
    const tolerance = Math.max(1e-8, Math.max(fromLots, balance) * 0.005);
    if (Math.abs(fromLots - balance) > tolerance) {
      mismatches.push({ symbol, lots: fromLots, balance });
    }
  }
  return mismatches.sort((a, b) => a.symbol.localeCompare(b.symbol));
}
