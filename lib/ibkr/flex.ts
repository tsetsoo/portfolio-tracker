import type { LotRow } from "@/lib/import/fifo-net";

/**
 * Interactive Brokers Flex Web Service. A saved Flex query (Reports → Flex
 * Queries) with an Open Positions section at lot level, in XML, is fetched
 * in two steps: SendRequest starts the statement and returns a reference
 * code, GetStatement returns it once IBKR has generated it.
 *
 * Open positions rather than trades: IBKR has already netted sells against
 * buys, so its lots are the holding as it stands, with their cost and open
 * date, however long ago they were bought.
 */

export const FLEX_BASE_URL =
  "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService";

export type FlexCredentials = { token: string; queryId: string };

/** IBKR_FLEX_TOKEN and IBKR_FLEX_QUERY_ID; null when unset. */
export function flexCredentialsFromEnv(
  env: Record<string, string | undefined> = process.env,
): FlexCredentials | null {
  const token = env.IBKR_FLEX_TOKEN?.trim();
  const queryId = env.IBKR_FLEX_QUERY_ID?.trim();
  if (!token || !queryId) return null;
  return { token, queryId };
}

export class FlexError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "FlexError";
  }
}

function tag(xml: string, name: string): string | undefined {
  const match = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return match?.[1]?.trim();
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

function attributes(element: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of element.matchAll(/([A-Za-z_][\w.-]*)="([^"]*)"/g)) {
    attrs[match[1]!] = match[2]!.replace(/&(amp|lt|gt|quot|apos);/g, (e) => ENTITIES[e]!);
  }
  return attrs;
}

/** Codes IBKR answers with while the statement is still being generated. */
const NOT_READY_CODES = new Set(["1003", "1004", "1005", "1006", "1007", "1008", "1009", "1019", "1021"]);
/** Codes that mean "too many requests": wait and ask again. */
const THROTTLED_CODES = new Set(["1018"]);

export type FlexFetchOptions = {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Polls of GetStatement before giving up. */
  maxPolls?: number;
  pollMs?: number;
};

export async function fetchFlexStatement(
  credentials: FlexCredentials,
  options: FlexFetchOptions = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxPolls = options.maxPolls ?? 20;
  const pollMs = options.pollMs ?? 5_000;

  async function getText(url: string): Promise<string> {
    const response = await fetchImpl(url, {
      // IBKR rejects requests without a user agent.
      headers: { "User-Agent": "portfolio-tracker/1.0" },
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new FlexError(`IBKR Flex: HTTP ${response.status}`);
    return response.text();
  }

  const params = (t: string, q: string) =>
    `t=${encodeURIComponent(t)}&q=${encodeURIComponent(q)}&v=3`;

  const sent = await getText(
    `${FLEX_BASE_URL}/SendRequest?${params(credentials.token, credentials.queryId)}`,
  );
  if (tag(sent, "Status") !== "Success") {
    throw new FlexError(
      `IBKR Flex: ${tag(sent, "ErrorMessage") ?? "request refused"}`,
      tag(sent, "ErrorCode"),
    );
  }
  const reference = tag(sent, "ReferenceCode");
  const statementUrl = tag(sent, "Url") ?? `${FLEX_BASE_URL}/GetStatement`;
  if (!reference) throw new FlexError("IBKR Flex: no reference code in the reply");

  for (let poll = 0; poll < maxPolls; poll += 1) {
    await sleep(pollMs);
    const body = await getText(`${statementUrl}?${params(credentials.token, reference)}`);
    if (!body.includes("<FlexStatementResponse")) return body;
    const code = tag(body, "ErrorCode");
    if (code && (NOT_READY_CODES.has(code) || THROTTLED_CODES.has(code))) continue;
    throw new FlexError(
      `IBKR Flex: ${tag(body, "ErrorMessage") ?? "statement not available"}`,
      code,
    );
  }
  throw new FlexError("IBKR Flex: statement still not ready, try again later");
}

/** "20251209;093015", "20251209", "2025-12-09 09:30:15" → "2025-12-09". */
function flexDate(value: string | undefined): string | null {
  const text = value?.trim() ?? "";
  const compact = text.match(/^(\d{4})(\d{2})(\d{2})/);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  return null;
}

export type FlexPositionsResult = {
  rows: LotRow[];
  errors: Array<{ line: number; message: string }>;
  /** A problem with the statement as a whole: nothing in it can be trusted. */
  fatal?: string;
  /**
   * Symbols held at IBKR that were skipped (not a stock, or missing data).
   * Their stored lots must be kept: the position is still there.
   */
  skippedSymbols: string[];
};

/** Lot ids from Flex; reconciling replaces the IBKR lots with these. */
export const IBKR_FLEX_ID_PREFIX = "ibkr:lot:";

/**
 * Open positions from a Flex statement. A position's lot-level rows are
 * used when the query gives them; a position with only a summary row
 * becomes one lot at its average cost. Only stocks and ETFs (asset
 * category STK) are equities here.
 */
export function parseFlexOpenPositions(xml: string): FlexPositionsResult {
  const errors: FlexPositionsResult["errors"] = [];
  const skipped = new Set<string>();
  if (!xml.includes("<FlexQueryResponse")) {
    const fatal = "Not a Flex statement in XML: set the query's format to XML";
    return { rows: [], errors: [], fatal, skippedSymbols: [] };
  }
  if (!xml.includes("<OpenPositions")) {
    const fatal = "The Flex query has no Open Positions section";
    return { rows: [], errors: [], fatal, skippedSymbols: [] };
  }

  const positions = [...xml.matchAll(/<OpenPosition\s[^>]*?\/?>/g)].map((m) => attributes(m[0]));
  const positionKey = (p: Record<string, string>) =>
    `${p.accountId ?? ""}|${p.conid ?? p.symbol?.trim().toUpperCase() ?? ""}`;
  // Decided per position: one stock can come with lots while another,
  // transferred in say, only has its summary.
  const withLots = new Set(
    positions.filter((p) => p.levelOfDetail?.toUpperCase() === "LOT").map(positionKey),
  );
  const rows: LotRow[] = [];
  const seen = new Map<string, number>();

  positions.forEach((position, index) => {
    const line = index + 1;
    const level = position.levelOfDetail?.toUpperCase() ?? "SUMMARY";
    const wanted = withLots.has(positionKey(position)) ? "LOT" : "SUMMARY";
    if (level !== wanted) return;

    const symbol = position.symbol?.trim().toUpperCase();
    const skip = (message: string) => {
      errors.push({ line, message });
      if (symbol) skipped.add(symbol);
    };
    const category = position.assetCategory?.toUpperCase();
    if (category && category !== "STK") {
      skip(`Skipped ${symbol ?? "position"}: asset category ${category}`);
      return;
    }
    const quantity = Number(position.position ?? position.quantity);
    const costPerUnit = Number(position.costBasisPrice);
    const currency = position.currency?.trim().toUpperCase();
    if (!symbol || !currency || !Number.isFinite(quantity) || !Number.isFinite(costPerUnit)) {
      if (!symbol) {
        errors.push({ line, message: "An open position has no symbol" });
        return;
      }
      skip(`Skipped ${symbol}: missing quantity, cost or currency (its stored lots are kept)`);
      return;
    }
    if (quantity <= 0) {
      skip(`Skipped ${symbol}: short or empty position`);
      return;
    }
    const opened =
      flexDate(position.openDateTime) ??
      flexDate(position.holdingPeriodDateTime) ??
      flexDate(position.reportDate);
    if (!opened) {
      skip(`Skipped ${symbol}: no open date (its stored lots are kept)`);
      return;
    }

    const key = [position.accountId ?? "", position.conid ?? symbol, position.openDateTime ?? opened].join("|");
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);

    rows.push({
      symbol,
      quantity,
      costPerUnit,
      costCurrency: currency,
      purchasedAt: opened,
      fees: 0,
      externalTradeId: `${IBKR_FLEX_ID_PREFIX}${key}${occurrence > 1 ? `#${occurrence}` : ""}`,
    });
  });

  // A symbol with some lots parsed and some skipped is still partly
  // unknown: keep its stored lots whole rather than replace half of them.
  const skippedSymbols = [...skipped].sort();
  return {
    rows: rows.filter((row) => !skipped.has(row.symbol)),
    errors,
    skippedSymbols,
  };
}
