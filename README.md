# Portfolio Tracker

Personal net-worth tracker (Next.js + SQLite).

> **Security note:** This app has no authentication or authorization. Anyone
> who can reach it can view and edit your holdings. Run it only on localhost
> or behind your own auth/reverse proxy — do **not** expose it directly to
> the internet.

## Setup

```bash
npm install
cp .env.example .env.local
npm run dev
```

## Tests

```bash
npm test
```

## Import (desktop)

- **Interactive Brokers** — Import → IBKR → Flex/Activity trades CSV (equities)
- **Binance** — Import → Binance → Spot Trade History (buys netted FIFO against sells) **or** Auto-Invest History (Success buys)
- **Crypto.com** — Import → Crypto.com → App or Exchange CSV (buys/sells/withdrawals netted FIFO; combine date-range exports first)
- **Revolut X** — Import → Revolut X → account statement CSV (buys costed from Value plus fee; Learn rewards are zero-cost lots; sells and withdrawals netted FIFO; fiat deposits/conversions skipped; a later statement shrinks or removes lots already imported that have since been sold; one file at a time)

USDT/USDC lots convert via USD for FX. Unsupported CoinGecko symbols import as lots but stay unpriced until mapped.

## Automatic sync (Interactive Brokers, Revolut X)

Once a day (after `SYNC_HOUR`, default 6, local time) the server pulls each
configured broker and makes its lots match what the broker holds now: new
positions are added, changed ones corrected, sold ones removed. Lots entered
by hand and other brokers are never touched. The first sync replaces lots
from earlier CSV imports of the same broker. Import → **Broker sync** shows
the last result and has **Preview** (changes nothing) and **Sync now**.
A failed sync changes nothing and is retried an hour later.

Credentials go in the server's env file (on the Mac host,
`~/server/services/portfolio/env`), then restart the service.

**Interactive Brokers** (Flex Web Service, read-only):

1. Client Portal → Performance & Reports → Flex Queries → create an
   *Activity Flex Query* with the **Open Positions** section, options
   **Lot**, all fields (at least symbol, conid, position, costBasisPrice,
   currency, assetCategory, openDateTime), format **XML**, period
   **Last Business Day**. Note its Query ID.
2. Same page → Flex Web Service Configuration → enable it and generate a
   token (valid up to a year; renew it when the sync starts failing).
3. `IBKR_FLEX_TOKEN=…` and `IBKR_FLEX_QUERY_ID=…`

**Revolut X** (REST API, signed with an Ed25519 key that never leaves the server):

1. Make a key pair:
   `openssl genpkey -algorithm ed25519 -out revolutx-private.pem && chmod 600 revolutx-private.pem`
   and print the public half with `openssl pkey -in revolutx-private.pem -pubout`.
2. Revolut X web app → Profile → API keys → create a key with that public
   key; don't give it trading permission if offered.
3. `REVOLUTX_API_KEY=…` and `REVOLUTX_PRIVATE_KEY_PATH=/absolute/path/revolutx-private.pem`
4. Optional: `REVOLUTX_HISTORY_START=2021-01-01` (when your Revolut X
   history begins; the API serves it 30 days at a time, so a sync takes a
   couple of minutes). If the history does not add up to the balances
   Revolut X reports, the sync stops and changes nothing.

`SYNC_ENABLED=0` turns the schedule off (it is on in production).

## Raspberry Pi (Tailscale)

Same layout idea as the todo app (`/opt/todo` → `/opt/portfolio`). Listens on **`:8081`** so it does not clash with todo on `:8080`.

The app runs in a **`node:22-bullseye` container** on the Pi's existing Docker. The
host is Raspbian Buster and cannot run Node 20+ natively (its libstdc++ only goes
to `GLIBCXX_3.4.25`; Node 20+ needs `3.4.26`), so the container supplies its own
userspace and the host OS is left alone. `better-sqlite3` is native, so the image
that builds a release is the image that runs it — CI stamps the tag into the
release as `NODE_IMAGE` and `run-container.sh` reads it back. Releases without
that file predate containerisation and fall back to the host's Node 18.

```bash
# once on the Pi
scp -r deploy/pi raspberrypi:~/portfolio-deploy
ssh raspberrypi 'cd ~/portfolio-deploy && sudo ./install-node.sh && sudo ./bootstrap.sh'
```

Deploys happen through GitHub Actions: a push to `main` builds the armv7
artifact, publishes it as the `pi-latest` release, and the Pi's
`portfolio-update.timer` picks it up within ~2 minutes. To force one without a
code change, run the **Deploy Pi** workflow via `workflow_dispatch`.

Then open `http://raspberrypi:8081` or `http://100.118.255.23:8081` on the tailnet.

### Price alerts

Alerts are evaluated in-process every 10 minutes and delivered by a Telegram
bot. Override the interval with `ALERTS_INTERVAL_MS`; a value below 60000, or
a non-numeric one, falls back to the 600000 default rather than being clamped
up to it. That floor is not a freshness guarantee, though: the pass fetches
quotes from `price_cache` without forcing a refresh, and that cache's TTL is
10 minutes, so an interval below 10 minutes just re-evaluates the same cached
price more often — the effective resolution of an alert stays at the quote
TTL no matter how low `ALERTS_INTERVAL_MS` is set. Create one with
[@BotFather](https://t.me/botfather), message it
once, and read your chat id from
`https://api.telegram.org/bot<token>/getUpdates`. Then on the Pi:

```bash
# /opt/portfolio is root-owned, so pi cannot create a file in it: make the
# file first (empty, pi-owned, 0600), then fill it. The install line blanks an
# existing portfolio.env, which is fine because the tee below rewrites it.
sudo install -o pi -g pi -m 0600 /dev/null /opt/portfolio/portfolio.env
sudo -u pi tee /opt/portfolio/portfolio.env >/dev/null <<'EOF'
TELEGRAM_BOT_TOKEN=123456:ABC...
TELEGRAM_CHAT_ID=42424242
EOF
sudo systemctl restart portfolio
```

A Pi bootstrapped before this feature landed has no `portfolio.env` at all
(only re-running `bootstrap.sh` writes the template), which is why the
`install` line comes first — without it `tee` fails with `Permission denied`.
`run-container.sh` passes the file to Docker with `--env-file` when it exists.

The file lives outside `releases/`, so deploys never overwrite it. Without
both variables the scheduler runs and reports `telegram-not-configured`
without sending anything.

#### Known limitations

- **Editing.** An alert's condition, cooldown and label can be edited in
  place. Changing the condition re-arms it (clears the cooldown). A percent
  alert keeps its baseline unless you tick "measure from the current price";
  turning a threshold alert into a percent alert always re-measures. Symbol,
  asset class and currency are fixed: delete and re-create to change those.
- **An alert's currency is frozen at create time.** Changing the portfolio base
  currency in Settings leaves existing alerts pinned to the old currency, and
  every pass then records `Quote currency … does not match alert currency …`
  instead of firing. Delete and re-create them after a base-currency change.
- **Equity alerts are limited by what Yahoo quotes in the base currency.** An
  alert stores its currency and never converts, so creation only succeeds if
  Yahoo returns the base currency for that ticker. Only EUR and GBP get
  exchange-suffix candidates (`.DE`, `.L`, …); with any other non-USD base
  currency just the bare ticker is tried, and a mismatch fails at create time
  with the opaque message `Yahoo quote currency mismatch for AAPL: USD != CHF`.
