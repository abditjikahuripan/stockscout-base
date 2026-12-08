# StockScout Base

**An analysis-only due-diligence agent for Coinbase tokenized stocks on Base.**

Paste a ticker (`NVDAc`, `AAPLc`, `TSLAc` — or just `NVDA`) or a Base contract address, and StockScout writes you a **sourced scoring memo**: price vs Chainlink reference value, multiplier, deepest Base pool liquidity, 24h volume, supply — every number labelled with its source. Nothing is invented; a number that isn't available is shown as unavailable.

Built 8–12 Dec 2026 for the **Base Stocks Maxxing builder quest — Agentic Stock Finance track**. Live demo: https://abditjikahuripan.github.io/stockscout-base/

> **Analysis only.** This app never trades, never holds keys, never asks you to trade, and has no feature that enables trading for anyone — including US users. A tokenized stock is a certificate over shares held in custody, not the share itself, and confers no voting rights. Nothing here is financial advice.

## What it does

| Step | What happens | Source |
|---|---|---|
| 1. Resolve | Ticker (or address) → registry record: contract, supply, multiplier, reference value (NAV), ISIN, prospectus | Coinbase Tokenized Stocks API |
| 2. Live market | Price, deepest pools, liquidity, 24h volume, price moves | GeckoTerminal (`network=base`) |
| 3. Cross-check | Second independent market price | CoinGecko `simple/price` |
| 4. On-chain proof | `totalSupply()` + `uiMultiplier()` read from the chain and compared with the API figures | Base public RPC |
| 5. Score | Our own 0–100 score + verdict + risk flags | See below |

### How the score works (0–100)

| Factor | Max | Notes |
|---|---|---|
| Price vs reference value | 25 | Market price vs Chainlink NAV. No NAV published → cross-check between two market prices instead (max 18), labelled as such |
| Multiplier (token : share) | 10 | 1.0 = one token redeems for one share. A multiplier ≠ 1 (e.g. SNDKc 8.0 after a split) is flagged with a pointer to the prospectus |
| Liquidity depth on Base | 20 | Deepest pool reserves |
| Volume vs size | 15 | 24h volume / FDV |
| Price stability (24h) | 10 | Single-day move of the top pool |
| Supply & issuance | 10 | Supply published + on-chain match + first-mint age + paused features |
| Holder concentration | 10 | **Scored neutral (5).** See honest gap below |

**Verdict:** ≥ 70 `RESEARCH` · 40–69 `CAUTION` · < 40 `AVOID`.

### Honest gaps (read before trusting a score)

- **Holder concentration is not measurable from free public sources on Base.** There is no `getTokenLargestAccounts` equivalent for EVM chains, and Basescan's holder API needs a paid key. The memo scores this neutral (5/10) and flags it every time — do not assume the supply is spread out.
- **NAV is published for only ~13 of 236 tokens** (as of 8 Dec 2026). For the rest, the price can only be cross-checked against a second market price, never against fair value.
- **CoinGecko's on-chain endpoints answer 401 without an API key** (verified 8 Dec 2026), so they are not used. GeckoTerminal — CoinGecko's on-chain data platform, free with no key — is the on-chain market source instead.

## Example results (live, 8 Dec 2026)

| Token | Score | Verdict | Notes |
|---|---|---|---|
| NVDAc | 90 | RESEARCH | $132.52 vs NAV $132.40 (+0.09%); deepest pool $4.19M; on-chain supply & multiplier match the API exactly |
| AAPLc | 86 | RESEARCH | $348.05 vs NAV $349.69 (−0.47%) |
| TSLAc | 79 | RESEARCH | At fair value, but −11.1% in 24h — flagged |
| AMDc | 79 | RESEARCH | No NAV published — price cross-checked only |
| SNDKc | 77 | RESEARCH | Multiplier 8.0 (stock split) — flagged, see prospectus |

## Demo

- **Live app:** https://abditjikahuripan.github.io/stockscout-base/
- **Demo video:** 52-second real screen recording with narration (`stockscout-base-demo.mp4`, in the project workspace) — NVDAc memo + AAPLc memo on the live app. Posted on X with the video (tag @buildonbase) as part of the submission; see `x-post-draft.md` in the workspace.
- **Repository:** https://github.com/abditjikahuripan/stockscout-base

## Run it

```bash
npm install
npm start          # http://localhost:3000
```

No API keys, no `.env` needed — every upstream is free and public. (Optional: `BASE_RPC_URL` to override the Base RPC endpoint, `PORT` to change the port.)

### API

- `GET /api/health` — liveness
- `GET /api/stocks` — full registry (236 tokens, cached 10 min)
- `GET /api/featured` — NVDAc, AAPLc, TSLAc, MSFTc, AMZNc, GOOGLc, METAc, AMDc with live prices
- `GET /api/scout?ticker=NVDAc` — full memo with score, pools, on-chain cross-check and a step-by-step trace
- `GET /api/scout?address=0xb200…` — same, by contract address

Every memo response includes `trace` (each upstream call, its status, timing and detail) so any number can be re-checked.

## Static mode (GitHub Pages)

The same frontend runs without a server at https://abditjikahuripan.github.io/stockscout-base/. The Coinbase API sends no CORS headers, so the browser cannot call it directly — the static site therefore resolves tickers against `docs/data/registry.json`, a **date-stamped snapshot** of the public registry (labelled as a snapshot in the UI), while prices, pools, supply and multiplier are still fetched **live in the browser** from GeckoTerminal, CoinGecko and Base RPC (all CORS-open). The Node server above is the canonical agent API and uses the live registry.

To refresh the snapshot, re-fetch the public list:

```bash
curl -s "https://api.coinbase.com/v1/tokenized-stocks?include_zero_supply=false&page_size=100" # paginate with page_token
```

## How this differs from existing products

Most tokenized-stock products are built to **trade** — brokers, DEX aggregators and portfolio apps (e.g. the showcase entries Glider, Deri Protocol, Zeus, Gifted Stock). StockScout does the opposite job: it is a **read-only due-diligence agent**. It never executes or enables a trade, and its whole product is the memo: is this token fairly priced versus its reference value, is the redemption ratio still 1:1, how deep is the Base pool, and can the on-chain numbers be trusted? That question is specific to Coinbase's B20 tokenized stocks (multiplier, NAV, prospectus) and no showcase entry we reviewed answers it in one place.

## What was built 8–12 Dec 2026

- 8 Dec: verified the data sources live (Coinbase Tokenized Stocks API — 236 tokens, paginated; GeckoTerminal Base pools; Base RPC `totalSupply()`/`uiMultiplier()` cross-check, matching the API to 15 decimals). Found CoinGecko on-chain endpoints key-gated in free mode; switched the on-chain market source to GeckoTerminal.
- 8 Dec: built the agent API + scoring (shared `docs/score.js`, used by server and static site alike) and the frontend (search, featured list, 236-token directory, memo with trace).
- 8 Dec: fixed a real bug found in testing — a missing market price scored as $0 instead of neutral (a `null → 0` coercion in the number helper); added a 429 retry for GeckoTerminal's free-tier limit.
- 9–12 Dec: demo video, submission.

## License

MIT. Data belongs to its providers (Coinbase, CoinGecko/GeckoTerminal, Base).
