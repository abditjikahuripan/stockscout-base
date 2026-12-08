// StockScout Base — agent API server
// Node 22+ + Express. Due-diligence agent for Coinbase tokenized stocks on
// Base (Agentic Stock Finance track, Base Stocks Maxxing).
//
// ANALYSIS ONLY: this app never executes trades, never holds keys, never
// asks a user to trade. It reads public data, scores it, and shows its
// sources. The token is a certificate over shares, not the share itself,
// and confers no voting rights — the app never claims otherwise.
//
// Data (all free, no key):
//   1. Coinbase Tokenized Stocks API — registry, supply, multiplier, NAV
//      (reference value), ISIN, prospectus.  https://api.coinbase.com/v1/tokenized-stocks
//   2. GeckoTerminal API (network=base) — live price, pools, liquidity, volume.
//   3. CoinGecko simple/price — second independent market price (cross-check).
//   4. Base public RPC — on-chain totalSupply() + uiMultiplier() cross-check.
// CoinGecko's on-chain endpoints answer 401 without a key (verified
// 2026-12-08), so they are NOT used; GeckoTerminal is the on-chain source.
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const Score = require('./public/score.js');

(function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
})();

const PORT = Number(process.env.PORT || 3000);
const CB_API = 'https://api.coinbase.com/v1/tokenized-stocks';
const GT_API = 'https://api.geckoterminal.com/api/v2';
const CG_API = 'https://api.coingecko.com/api/v3';
const BASE_RPCS = [...new Set([
  (process.env.BASE_RPC_URL || 'https://mainnet.base.org').trim(),
  'https://base.publicnode.com',
  'https://mainnet.base.org',
])];

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '64kb' }));

// ---------- cache + polite fetch ----------
const cache = new Map(); // key -> { at, ttl, body }
function cacheGet(key, ttlMs) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (hit.ttl || ttlMs)) return hit.body;
  return null;
}
function cacheSet(key, body, ttlMs) { cache.set(key, { at: Date.now(), ttl: ttlMs, body }); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// GeckoTerminal free tier is ~30 calls/min: one retry after a pause on 429,
// then fail honestly (the memo scores that input neutral and says so).
async function gtFetch(url, ttlMs = 60_000) {
  try {
    return await getJson(url, { ttlMs });
  } catch (e) {
    if (e.status === 429) {
      await sleep(6000);
      return getJson(url, { ttlMs });
    }
    throw e;
  }
}

async function getJson(url, { ttlMs = 60_000, headers = {}, timeoutMs = 20000, cacheKey = null } = {}) {
  const key = cacheKey || url;
  const hit = cacheGet(key, ttlMs);
  if (hit) return { body: hit, cached: true, status: 200 };
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'StockScout-Base/1.0', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} on ${url}: ${JSON.stringify(body).slice(0, 300)}`);
    err.status = res.status; err.url = url; err.body = body;
    if (hit) return { body: hit, cached: true, status: 200, stale: true };
    throw err;
  }
  cacheSet(key, body, ttlMs);
  return { body, cached: false, status: res.status };
}

// ---------- Base public RPC (free, no key) ----------
async function baseRpc(method, params, timeoutMs = 15000) {
  let lastErr = null;
  for (const rpcUrl of BASE_RPCS) {
    try {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const j = await res.json();
      if (j.error) throw new Error(`Base RPC ${method}: ${j.error.message || JSON.stringify(j.error)}`);
      return j.result;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
const SEL_TOTAL_SUPPLY = '0x18160ddd';   // totalSupply()
const SEL_UI_MULTIPLIER = '0xa60bf13d';   // uiMultiplier() — B20 / ERC-8056
async function ethCall(address, data) {
  const hex = await baseRpc('eth_call', [{ to: address, data }, 'latest']);
  return hex;
}
function hexToBigInt(hex) { try { return BigInt(hex); } catch { return null; } }

// ---------- Coinbase Tokenized Stocks API (paginated, no key) ----------
const REGISTRY_TTL_MS = 10 * 60_000;
async function getRegistry(trace) {
  const cached = cacheGet('registry', REGISTRY_TTL_MS);
  if (cached) {
    trace.push({ step: 'Token registry', endpoint: 'GET /v1/tokenized-stocks (cached)', status: 'ok', ms: 0, detail: `${cached.length} tokens (cache, ≤10 min old)` });
    return cached;
  }
  const t0 = Date.now();
  const tokens = [];
  let pageToken = null;
  let pages = 0;
  try {
    do {
      const url = `${CB_API}?include_zero_supply=false&page_size=100${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''}`;
      const { body } = await getJson(url, { ttlMs: 60_000, cacheKey: `cb-page-${pageToken || 'first'}` });
      tokens.push(...(body.tokens || []));
      pageToken = body.next_page_token || null;
      pages++;
      if (pages > 10) break;
    } while (pageToken);
    cacheSet('registry', tokens, REGISTRY_TTL_MS);
    trace.push({ step: 'Token registry', endpoint: 'GET /v1/tokenized-stocks (paginated)', status: 'ok', ms: Date.now() - t0, detail: `${tokens.length} tokens across ${pages} page(s)` });
    return tokens;
  } catch (e) {
    trace.push({ step: 'Token registry', endpoint: 'GET /v1/tokenized-stocks', status: 'error', ms: Date.now() - t0, detail: e.message });
    throw e;
  }
}

function normalizeTicker(raw) {
  let s = String(raw || '').trim().toUpperCase();
  // Accept NVDA, NVDAc, NVDAx (xStocks-style) — all map to the Coinbase token NVDAc.
  if (/^[A-Z]{1,5}[CX]$/.test(s)) s = s.slice(0, -1) + 'C';
  else if (/^[A-Z]{1,5}$/.test(s)) s = s + 'C';
  return s;
}
function isAddress(s) { return /^0x[0-9a-fA-F]{40}$/.test(String(s || '').trim()); }

// ---------- GeckoTerminal ----------
function normGtToken(d) {
  const a = d.attributes || {};
  return {
    address: a.address,
    name: a.name,
    symbol: a.symbol,
    decimals: a.decimals,
    priceUsd: Score.num(a.price_usd),
    fdvUsd: Score.num(a.fdv_usd),
    marketCapUsd: Score.num(a.market_cap_usd),
    reserveUsd: Score.num(a.total_reserve_in_usd),
    volume24hUsd: Score.num(a.volume_usd && a.volume_usd.h24),
    totalSupply: Score.num(a.normalized_total_supply),
    coingeckoCoinId: a.coingecko_coin_id || null,
    topPools: (d.relationships && d.relationships.top_pools && d.relationships.top_pools.data || []).map((p) => String(p.id).replace(/^base_/, '')),
  };
}
function normGtPool(d) {
  const a = d.attributes || {};
  const [baseSym, quoteSym] = (a.name || ' / ').split(' / ');
  return {
    poolAddress: a.address,
    name: a.name,
    baseSymbol: (baseSym || '').trim(),
    quoteSymbol: (quoteSym || '').trim(),
    dex: (d.relationships && d.relationships.dex && d.relationships.dex.data && d.relationships.dex.data.id) || null,
    priceUsd: Score.num(a.base_token_price_usd),
    fdvUsd: Score.num(a.fdv_usd),
    marketCapUsd: Score.num(a.market_cap_usd),
    liquidityUsd: Score.num(a.reserve_in_usd),
    volume24hUsd: Score.num(a.volume_usd && a.volume_usd.h24),
    volume1hUsd: Score.num(a.volume_usd && a.volume_usd.h1),
    change24hPct: Score.num(a.price_change_percentage && a.price_change_percentage.h24),
    change6hPct: Score.num(a.price_change_percentage && a.price_change_percentage.h6),
    change1hPct: Score.num(a.price_change_percentage && a.price_change_percentage.h1),
    txns24h: a.transactions && a.transactions.h24 || null,
    poolCreatedAt: a.pool_created_at || null,
    poolAgeDays: Score.ageDays(a.pool_created_at),
  };
}

// ---------- API ----------
app.get('/api/health', (req, res) => {
  res.json({ ok: true, app: 'stockscout-base', version: '1.0.0', chain: 'Base (8453)', mode: 'free — no API keys', time: new Date().toISOString() });
});

app.get('/api/stocks', async (req, res) => {
  const trace = [];
  try {
    const tokens = await getRegistry(trace);
    res.json({
      count: tokens.length,
      tokens: tokens.map((t) => ({
        symbol: t.symbol, name: t.name, contractAddress: t.contract_address,
        decimals: t.decimals, totalSupply: t.total_supply, multiplier: t.multiplier,
        navPrice: t.nav_price ?? null, navPriceUpdatedAt: t.nav_price_updated_at || null,
        isin: t.isin || null, adgmIsin: t.adgm_isin || null,
        firstMintDate: t.first_mint_date || null, pausedFeatures: t.paused_features || [],
        iconUrl: t.icon_url || null, prospectusUrl: `https://api.coinbase.com/v1/tokenized-stocks/prospectus/${encodeURIComponent(t.symbol)}.pdf`,
      })),
      generatedAt: new Date().toISOString(), trace,
    });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message, trace });
  }
});

const FEATURED = ['NVDAc', 'AAPLc', 'TSLAc', 'MSFTc', 'AMZNc', 'GOOGLc', 'METAc', 'AMDc'];

app.get('/api/featured', async (req, res) => {
  const trace = [];
  try {
    const tokens = await getRegistry(trace);
    const out = [];
    for (const sym of FEATURED) {
      const reg = tokens.find((t) => t.symbol === sym);
      if (!reg) continue;
      let gt = null;
      try {
        const { body } = await gtFetch(`${GT_API}/networks/base/tokens/${reg.contract_address}`);
        gt = normGtToken(body.data);
      } catch (e) {
        trace.push({ step: `Featured ${sym}`, endpoint: 'GeckoTerminal token', status: 'error', ms: 0, detail: e.message });
      }
      out.push({
        symbol: reg.symbol, name: reg.name, contractAddress: reg.contract_address,
        iconUrl: reg.icon_url || null, navPrice: reg.nav_price ?? null, multiplier: reg.multiplier,
        totalSupply: reg.total_supply, firstMintDate: reg.first_mint_date || null,
        priceUsd: gt ? gt.priceUsd : null, volume24hUsd: gt ? gt.volume24hUsd : null,
        liquidityUsd: gt ? gt.reserveUsd : null, fdvUsd: gt ? gt.fdvUsd : null,
      });
      await sleep(1100);
    }
    trace.push({ step: 'Featured list', endpoint: 'GeckoTerminal token × 8', status: 'ok', ms: 0, detail: `${out.length} featured tokens` });
    res.json({ featured: out, generatedAt: new Date().toISOString(), trace });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message, trace });
  }
});

app.get('/api/scout', async (req, res) => {
  const { ticker, address, query } = req.query;
  const input = ticker || address || query;
  const trace = [];
  const tStart = Date.now();
  try {
    if (!input) {
      return res.status(400).json({ error: 'Provide ?ticker=NVDAc (or NVDA / NVDAx) or ?address=0x… (Base contract address).' });
    }
    if (address && !isAddress(address)) {
      return res.status(400).json({ error: 'That does not look like a Base contract address (0x + 40 hex chars).' });
    }

    // 1) Resolve to a registry record.
    const tokens = await getRegistry(trace);
    let reg = null;
    let resolvedBy = null;
    if (address) {
      reg = tokens.find((t) => t.contract_address.toLowerCase() === String(address).trim().toLowerCase()) || null;
      resolvedBy = reg ? 'address → registry' : 'address (not in registry)';
    } else {
      const sym = normalizeTicker(input);
      reg = tokens.find((t) => t.symbol.toUpperCase() === sym) || null;
      resolvedBy = reg ? `ticker ${sym} → registry` : `ticker ${sym} (not in registry)`;
    }
    if (!reg && !address) {
      // Last resort: the metadata endpoint resolves a ticker directly.
      const t0 = Date.now();
      try {
        const { body } = await getJson(`${CB_API}/metadata/${encodeURIComponent(String(input).trim())}`, { ttlMs: 60_000 });
        reg = { symbol: body.symbol, name: body.name, contract_address: body.contract_address, description: body.description, adgm_isin: body.adgm_isin || null };
        resolvedBy = `ticker → /metadata/${input}`;
        trace.push({ step: 'Resolve ticker', endpoint: `GET /metadata/${input}`, status: 'ok', ms: Date.now() - t0, detail: `${reg.name} (${reg.symbol})` });
      } catch (e) {
        trace.push({ step: 'Resolve ticker', endpoint: `GET /metadata/${input}`, status: 'error', ms: Date.now() - t0, detail: e.message });
        return res.status(404).json({ error: `No Coinbase tokenized stock found for "${input}". Try a ticker like NVDAc, AAPLc, TSLAc — or a Base contract address from the token directory.`, trace });
      }
    }
    if (!reg) {
      return res.status(404).json({ error: `Address ${address} is not a Coinbase tokenized stock in the registry. Same-name tokens from other issuers exist — always check the full address against the registry.`, trace });
    }
    const contractAddress = reg.contract_address;
    trace.push({ step: 'Resolve token', endpoint: 'Coinbase Tokenized Stocks API registry', status: 'ok', ms: 0, detail: `${reg.name} (${reg.symbol}) — ${contractAddress} (${resolvedBy})` });

    // 2) GeckoTerminal: live token + top pools (sequential, polite).
    let gt = null;
    let pools = [];
    {
      const t0 = Date.now();
      try {
        const { body } = await gtFetch(`${GT_API}/networks/base/tokens/${contractAddress}`);
        gt = normGtToken(body.data);
        trace.push({ step: 'Live market data', endpoint: 'GET /networks/base/tokens/{address} (GeckoTerminal)', status: 'ok', ms: Date.now() - t0, detail: `price $${gt.priceUsd}, 24h vol ${Score.fmtUsd(gt.volume24hUsd)}, reserves ${Score.fmtUsd(gt.reserveUsd)}` });
      } catch (e) {
        trace.push({ step: 'Live market data', endpoint: 'GET /networks/base/tokens/{address} (GeckoTerminal)', status: 'error', ms: Date.now() - t0, detail: e.message });
      }
    }
    if (gt && gt.topPools.length) {
      for (const poolAddr of gt.topPools.slice(0, 3)) {
        const t0 = Date.now();
        try {
          const { body } = await gtFetch(`${GT_API}/networks/base/pools/${poolAddr}`);
          pools.push(normGtPool(body.data));
          trace.push({ step: 'Pool detail', endpoint: `GET /networks/base/pools/${poolAddr.slice(0, 10)}… (GeckoTerminal)`, status: 'ok', ms: Date.now() - t0, detail: `${pools[pools.length - 1].name} — liquidity ${Score.fmtUsd(pools[pools.length - 1].liquidityUsd)}` });
        } catch (e) {
          trace.push({ step: 'Pool detail', endpoint: `GET /networks/base/pools/${poolAddr.slice(0, 10)}… (GeckoTerminal)`, status: 'error', ms: Date.now() - t0, detail: e.message });
        }
        await sleep(400);
      }
    }
    const topPool = pools.length ? [...pools].sort((a, b) => (b.liquidityUsd || 0) - (a.liquidityUsd || 0))[0] : null;

    // 3) CoinGecko simple/price — second independent market price.
    let crossPrice = null;
    if (gt && gt.coingeckoCoinId) {
      const t0 = Date.now();
      try {
        const { body } = await getJson(`${CG_API}/simple/price?ids=${encodeURIComponent(gt.coingeckoCoinId)}&vs_currencies=usd&include_24hr_change=true`, { ttlMs: 60_000 });
        crossPrice = Score.num(body[gt.coingeckoCoinId] && body[gt.coingeckoCoinId].usd);
        trace.push({ step: 'Price cross-check', endpoint: 'GET /simple/price (CoinGecko)', status: 'ok', ms: Date.now() - t0, detail: crossPrice != null ? `$${crossPrice} (${gt.coingeckoCoinId})` : 'no price returned' });
      } catch (e) {
        trace.push({ step: 'Price cross-check', endpoint: 'GET /simple/price (CoinGecko)', status: 'error', ms: Date.now() - t0, detail: e.message });
      }
    }

    // 4) Base RPC — on-chain totalSupply() + uiMultiplier() cross-check.
    let supplyOnchain = null, multOnchain = null;
    {
      const t0 = Date.now();
      try {
        const [supHex, multHex] = await Promise.all([
          ethCall(contractAddress, SEL_TOTAL_SUPPLY),
          ethCall(contractAddress, SEL_UI_MULTIPLIER),
        ]);
        const supRaw = hexToBigInt(supHex);
        const multRaw = hexToBigInt(multHex);
        const dec = Number(reg.decimals || 8);
        if (supRaw != null) supplyOnchain = Number(supRaw) / 10 ** dec;
        if (multRaw != null) multOnchain = Number(multRaw) / 1e18;
        trace.push({ step: 'On-chain cross-check', endpoint: 'Base RPC eth_call totalSupply() + uiMultiplier()', status: 'ok', ms: Date.now() - t0, detail: `supply ${supplyOnchain != null ? supplyOnchain.toLocaleString() : '—'}, multiplier ${multOnchain != null ? multOnchain.toFixed(6) : '—'}` });
      } catch (e) {
        trace.push({ step: 'On-chain cross-check', endpoint: 'Base RPC eth_call', status: 'error', ms: Date.now() - t0, detail: e.message });
      }
    }

    // 5) Score (shared module — same math as the static site).
    const marketPrice = (topPool && topPool.priceUsd) ?? (gt && gt.priceUsd) ?? null;
    const scoreCtx = {
      symbol: reg.symbol, name: reg.name,
      navPrice: reg.nav_price ?? null, navPriceUpdatedAt: reg.nav_price_updated_at || null,
      marketPrice, marketPriceSource: topPool ? 'GeckoTerminal top pool' : 'GeckoTerminal token',
      crossPrice, crossPriceSource: gt && gt.coingeckoCoinId ? `CoinGecko simple/price (${gt.coingeckoCoinId})` : null,
      multiplier: reg.multiplier ?? null, multiplierOnchain: multOnchain,
      topPool, pools,
      totalSupplyApi: reg.total_supply ?? null, totalSupplyOnchain: supplyOnchain,
      firstMintDate: reg.first_mint_date || null, pausedFeatures: reg.paused_features || [],
      isin: reg.isin || null, adgmIsin: reg.adgm_isin || null,
    };
    const score = Score.computeScore(scoreCtx);
    const summary = Score.buildSummary({ ...scoreCtx, score });

    res.json({
      target: { input: String(input), symbol: reg.symbol, contractAddress },
      name: reg.name, symbol: reg.symbol,
      registry: {
        contractAddress, decimals: reg.decimals, isin: reg.isin || null, adgmIsin: reg.adgm_isin || null,
        totalSupply: reg.total_supply ?? null, multiplier: reg.multiplier ?? null,
        navPrice: reg.nav_price ?? null, navPriceUpdatedAt: reg.nav_price_updated_at || null,
        firstMintDate: reg.first_mint_date || null, pausedFeatures: reg.paused_features || [],
        iconUrl: reg.icon_url || null,
        prospectusUrl: `https://api.coinbase.com/v1/tokenized-stocks/prospectus/${encodeURIComponent(reg.symbol)}.pdf`,
        description: (reg.description || '').split('\n')[0] || null,
      },
      market: {
        priceUsd: marketPrice, priceSource: scoreCtx.marketPriceSource,
        crossPriceUsd: crossPrice, crossPriceSource: scoreCtx.crossPriceSource,
        fdvUsd: (gt && gt.fdvUsd) ?? (topPool && topPool.fdvUsd) ?? null,
        marketCapUsd: (gt && gt.marketCapUsd) ?? (topPool && topPool.marketCapUsd) ?? null,
        volume24hUsd: (gt && gt.volume24hUsd) ?? (topPool && topPool.volume24hUsd) ?? null,
        totalReserveUsd: gt && gt.reserveUsd,
      },
      pools, topPool,
      onchain: { totalSupply: supplyOnchain, multiplier: multOnchain, chain: 'Base (8453)', rpc: BASE_RPCS[0] },
      score, summary,
      generatedAt: new Date().toISOString(),
      tookMs: Date.now() - tStart,
      trace,
    });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message, trace });
  }
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => {
  console.log(`StockScout Base running on http://localhost:${PORT} (free mode — no API keys)`);
});
