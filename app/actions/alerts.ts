"use server";

import { revalidatePath } from "next/cache";

import { allowedAlertCurrencies } from "@/lib/alerts/currencies";
import {
  createAlert,
  deleteAlert,
  getAlert,
  setAlertEnabled,
  updateAlert,
} from "@/lib/alerts/repo";
import { resolveAlertSymbol } from "@/lib/alerts/resolve-symbol";
import { runAlertsNow, type RunAlertsResult } from "@/lib/alerts/run";
import {
  createTelegramNotifier,
  telegramConfigFromEnv,
} from "@/lib/alerts/telegram";
import type { AlertDirection, AlertKind } from "@/lib/alerts/types";
import { getDb } from "@/lib/db/client";
import { createQuoteService } from "@/lib/quotes/service";
import type { AssetClass } from "@/lib/quotes/types";
import { getSettings } from "@/lib/settings";

export type ActionResult = { ok: true } | { ok: false; error: string };

export interface CreateAlertInput {
  symbol: string;
  assetClass: AssetClass;
  kind: AlertKind;
  direction: AlertDirection;
  targetPrice?: number;
  /** Whole percent as typed by the user: 5 means 5%. */
  percentWhole?: number;
  cooldownMinutes?: number;
  label?: string;
  /** Defaults to the portfolio base currency when omitted. */
  currency?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function revalidateAlerts(): void {
  revalidatePath("/alerts");
}

/**
 * The checks shared by create and update: the kind/direction/value pairing
 * and the cooldown. Returns an error message, or null when the input is fine.
 */
function validateCondition(input: {
  kind: AlertKind;
  direction: AlertDirection;
  targetPrice?: number;
  percentWhole?: number;
  cooldownMinutes?: number;
}): string | null {
  if (input.kind === "threshold") {
    if (input.targetPrice == null || !Number.isFinite(input.targetPrice)) {
      return "A target price is required";
    }
    if (input.targetPrice <= 0) return "Target price must be above zero";
    if (input.direction !== "above" && input.direction !== "below") {
      return 'A threshold alert needs direction "above" or "below"';
    }
  } else if (input.kind === "percent_move") {
    if (input.percentWhole == null || !Number.isFinite(input.percentWhole)) {
      return "A percentage is required";
    }
    if (input.percentWhole <= 0) return "Percentage must be above zero";
    if (
      input.direction !== "up" &&
      input.direction !== "down" &&
      input.direction !== "either"
    ) {
      return 'A percent alert needs direction "up", "down", or "either"';
    }
  } else {
    return "Unknown alert kind";
  }

  // A zero or negative cooldown makes inCooldown() always false, so a
  // crossed alert would fire on every pass forever. The form blocks it, but
  // this action is the trust boundary.
  if (input.cooldownMinutes != null) {
    if (!Number.isInteger(input.cooldownMinutes) || input.cooldownMinutes < 1) {
      return "Cooldown must be a whole number of minutes, at least 1";
    }
  }
  return null;
}

export async function createAlertAction(
  input: CreateAlertInput,
): Promise<ActionResult> {
  try {
    const db = getDb();

    // Cheap checks first: a typo'd form must not burn a rate-limited
    // CoinGecko/Yahoo call inside resolveAlertSymbol.
    const invalid = validateCondition(input);
    if (invalid) return { ok: false, error: invalid };

    const { baseCurrency } = getSettings(db);
    const requestedCurrency = (input.currency ?? baseCurrency)
      .trim()
      .toUpperCase();
    const allowedCurrencies = allowedAlertCurrencies(db);
    if (!allowedCurrencies.includes(requestedCurrency)) {
      return {
        ok: false,
        error: `Currency must be one of: ${allowedCurrencies.join(", ")}`,
      };
    }

    const resolved = await resolveAlertSymbol(
      input.symbol,
      input.assetClass,
      requestedCurrency,
      createQuoteService(db, globalThis.fetch),
    );

    // A zero anchor satisfies the anchor_price IS NOT NULL check but strands a
    // percent alert on "missing-anchor" forever.
    if (!Number.isFinite(resolved.price) || resolved.price <= 0) {
      return {
        ok: false,
        error: `Could not get a usable price for ${resolved.symbol}`,
      };
    }

    // force: true only proves the provider was asked; on a provider failure
    // the quote service still returns a cached (possibly stale) row. Anchor
    // on that and the very next pass can fire on a move that never happened.
    if (resolved.stale) {
      return {
        ok: false,
        error: `The price for ${resolved.symbol} could not be refreshed right now. Try again shortly.`,
      };
    }

    createAlert(db, {
      symbol: resolved.symbol,
      assetClass: input.assetClass,
      kind: input.kind,
      direction: input.direction,
      targetPrice: input.kind === "threshold" ? input.targetPrice : null,
      percent:
        input.kind === "percent_move" ? input.percentWhole! / 100 : null,
      anchorPrice: resolved.price,
      currency: resolved.currency,
      label: input.label,
      cooldownMinutes: input.cooldownMinutes,
    });

    revalidateAlerts();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export interface UpdateAlertInput {
  kind: AlertKind;
  direction: AlertDirection;
  targetPrice?: number;
  /** Whole percent as typed by the user: 5 means 5%. */
  percentWhole?: number;
  cooldownMinutes?: number;
  label?: string;
  /**
   * Re-measure a percent alert from the current price. Forced when a
   * threshold alert becomes a percent alert: its stored reference is the
   * price from create time, which is no baseline to measure a move from.
   */
  resetBaseline?: boolean;
}

/**
 * Edits an alert in place. Symbol, asset class and currency are not
 * editable (a different symbol is a different alert); everything else is.
 * Only a baseline reset prices the symbol, so a plain edit never spends a
 * provider call.
 */
export async function updateAlertAction(
  id: string,
  input: UpdateAlertInput,
): Promise<ActionResult> {
  try {
    const db = getDb();
    const invalid = validateCondition(input);
    if (invalid) return { ok: false, error: invalid };

    const current = getAlert(db, id);
    if (!current) return { ok: false, error: "That alert no longer exists" };

    const needsAnchor =
      input.kind === "percent_move" &&
      (input.resetBaseline === true || current.kind !== "percent_move");

    let newAnchorPrice: number | null = null;
    if (needsAnchor) {
      const resolved = await resolveAlertSymbol(
        current.symbol,
        current.assetClass,
        current.currency,
        createQuoteService(db, globalThis.fetch),
      );
      if (!Number.isFinite(resolved.price) || resolved.price <= 0) {
        return {
          ok: false,
          error: `Could not get a usable price for ${resolved.symbol}`,
        };
      }
      if (resolved.stale) {
        return {
          ok: false,
          error: `The price for ${resolved.symbol} could not be refreshed right now. Try again shortly.`,
        };
      }
      newAnchorPrice = resolved.price;
    }

    updateAlert(db, id, {
      kind: input.kind,
      direction: input.direction,
      targetPrice: input.kind === "threshold" ? input.targetPrice : null,
      percent:
        input.kind === "percent_move" ? input.percentWhole! / 100 : null,
      newAnchorPrice,
      label: input.label,
      cooldownMinutes: input.cooldownMinutes,
    });

    revalidateAlerts();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export async function deleteAlertAction(id: string): Promise<void> {
  deleteAlert(getDb(), id);
  revalidateAlerts();
}

export async function toggleAlertAction(
  id: string,
  enabled: boolean,
): Promise<void> {
  setAlertEnabled(getDb(), id, enabled);
  revalidateAlerts();
}

export async function runAlertsNowAction(): Promise<RunAlertsResult> {
  const result = await runAlertsNow();
  revalidateAlerts();
  return result;
}

export async function sendTestMessageAction(): Promise<ActionResult> {
  const config = telegramConfigFromEnv();
  if (!config) {
    return {
      ok: false,
      error: "Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID first",
    };
  }
  try {
    await createTelegramNotifier(config, globalThis.fetch).send(
      "✅ Portfolio Ledger test message — alerts are wired up.",
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}
