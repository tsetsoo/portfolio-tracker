import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * Read-only client for the Revolut X REST API (https://revx.revolut.com/api).
 *
 * Every request carries three headers: the API key, a millisecond
 * timestamp, and an Ed25519 signature, base64, over
 *
 *   timestamp + METHOD + path (from /api) + query string (no "?") + body
 *
 * which is what Revolut's own client (@revolut/revolut-x-api) signs.
 */

export const REVOLUTX_BASE_URL = "https://revx.revolut.com";

export type RevolutXCredentials = {
  apiKey: string;
  privateKey: KeyObject;
};

export type RevolutXLeg = {
  amount: string;
  currency: string;
  account?: { type?: string };
};

export type RevolutXTransaction = {
  id: string;
  status: string;
  type: string;
  source?: RevolutXLeg;
  destination?: RevolutXLeg;
  created_date: number;
  processed_date?: number;
};

export type RevolutXBalance = {
  currency: string;
  available?: string;
  reserved?: string;
  staked?: string;
  total: string;
};

/** Credentials from REVOLUTX_API_KEY and REVOLUTX_PRIVATE_KEY_PATH; null when unset. */
export function revolutXCredentialsFromEnv(
  env: Record<string, string | undefined> = process.env,
): RevolutXCredentials | null {
  const apiKey = env.REVOLUTX_API_KEY?.trim();
  const keyPath = env.REVOLUTX_PRIVATE_KEY_PATH?.trim();
  if (!apiKey || !keyPath) return null;
  return {
    apiKey,
    privateKey: createPrivateKey(readFileSync(keyPath, "utf8")),
  };
}

export function buildQueryString(
  params: Record<string, string | number | undefined>,
): string {
  return Object.entries(params)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
    .map(([key, value]) => [key, String(value)] as const)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
}

export function signRevolutXRequest(
  privateKey: KeyObject,
  timestamp: string,
  method: string,
  path: string,
  query = "",
  body = "",
): string {
  const message = `${timestamp}${method.toUpperCase()}${path}${query}${body}`;
  return sign(null, Buffer.from(message, "utf8"), privateKey).toString("base64");
}

export type RevolutXClientOptions = {
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Waits allowed on a 429 before giving up. */
  maxRetries?: number;
};

const DAY_MS = 86_400_000;
/** The transactions endpoint takes at most 30 days per request. */
const WINDOW_MS = 30 * DAY_MS;
/**
 * The transactions endpoint costs one token per day of range, against
 * 1,000 tokens a minute: a 30-day request every 2.1 s stays under it.
 */
const WINDOW_PAUSE_MS = 2_100;
const REQUEST_TIMEOUT_MS = 20_000;

export class RevolutXApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "RevolutXApiError";
  }
}

export function createRevolutXClient(
  credentials: RevolutXCredentials,
  options: RevolutXClientOptions = {},
) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxRetries = options.maxRetries ?? 5;

  async function get<T>(
    path: string,
    params: Record<string, string | number | undefined> = {},
  ): Promise<T> {
    const query = buildQueryString(params);
    for (let attempt = 0; ; attempt += 1) {
      const timestamp = String(now());
      const response = await fetchImpl(
        `${REVOLUTX_BASE_URL}${path}${query ? `?${query}` : ""}`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            "X-Revx-API-Key": credentials.apiKey,
            "X-Revx-Timestamp": timestamp,
            "X-Revx-Signature": signRevolutXRequest(
              credentials.privateKey,
              timestamp,
              "GET",
              path,
              query,
            ),
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (response.status === 429 && attempt < maxRetries) {
        // Revolut X gives Retry-After in milliseconds (not HTTP's seconds);
        // at least a second either way, so retries cannot burn out at once.
        const retryAfter = Number(response.headers.get("Retry-After"));
        await sleep(
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.max(retryAfter, 1_000)
            : 5_000,
        );
        continue;
      }
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const body = (await response.json()) as { message?: string };
          if (body?.message) message = `${message}: ${body.message}`;
        } catch {
          // not JSON; keep the status
        }
        throw new RevolutXApiError(`Revolut X ${path}: ${message}`, response.status);
      }
      return (await response.json()) as T;
    }
  }

  return {
    async balances(): Promise<RevolutXBalance[]> {
      return get<RevolutXBalance[]>("/api/1.0/balances");
    },

    /** Every transaction from `since` until now, oldest window first. */
    async transactionsSince(since: number): Promise<RevolutXTransaction[]> {
      const all: RevolutXTransaction[] = [];
      const seen = new Set<string>();
      const end = now();
      for (let start = since; start < end; start += WINDOW_MS) {
        if (start > since) await sleep(WINDOW_PAUSE_MS);
        const windowEnd = Math.min(start + WINDOW_MS, end);
        let cursor: string | undefined;
        do {
          // Each page costs the window's 30 tokens again: pace them too.
          if (cursor) await sleep(WINDOW_PAUSE_MS);
          const page = await get<{
            data: RevolutXTransaction[];
            metadata?: { next_cursor?: string };
          }>("/api/1.0/transactions", {
            start_date: start,
            end_date: windowEnd,
            cursor,
            limit: 1900,
          });
          for (const tx of page.data ?? []) {
            // Window edges are inclusive on both ends.
            if (seen.has(tx.id)) continue;
            seen.add(tx.id);
            all.push(tx);
          }
          const next = page.metadata?.next_cursor || undefined;
          // A cursor that does not move would page forever.
          cursor = next && next !== cursor ? next : undefined;
        } while (cursor);
      }
      return all;
    },
  };
}

export type RevolutXClient = ReturnType<typeof createRevolutXClient>;
